import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processAttachment, processAttachments } from '../attachmentProcessor';

const KB = 1024;
const MB = 1024 * 1024;

/** A base64 payload whose decoded size, as encodeCanvas estimates it, is about `kb` kilobytes */
const base64OfKb = (kb: number) => 'A'.repeat(Math.ceil((kb * KB * 4) / 3));

const fileOf = (bytes: number, type: string, name = 'file.bin') =>
  new File([new Uint8Array(bytes).fill(7)], name, { type });

/** Build a File whose `.size` reports `reportedBytes` without allocating huge buffers. */
function sparseFile(reportedBytes: number, type: string, name: string): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: reportedBytes });
  return file;
}

describe('attachmentProcessor', () => {
  // jsdom has no canvas and never loads images: stub both. toDataURL answers per
  // requested type, the way a browser falls back to PNG for types it can't encode.
  let encoderOutput: Record<string, string>;
  let imageLoads: number;
  const { createObjectURL, revokeObjectURL } = URL;

  beforeEach(() => {
    encoderOutput = {};
    imageLoads = 0;

    vi.stubGlobal(
      'Image',
      class {
        width = 800;
        height = 600;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_url: string) {
          imageLoads++;
          queueMicrotask(() => this.onload?.());
        }
      }
    );
    URL.createObjectURL = vi.fn(() => 'blob:mock');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(
      (type?: string) => encoderOutput[type ?? 'image/png'] ?? 'data:,'
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
  });

  describe('small compressible images pass through untouched', () => {
    it.each([
      ['image/jpeg', 'photo.jpg'],
      ['image/png', 'shot.png'],
      ['image/gif', 'anim.gif'],
      ['image/webp', 'pic.webp'],
    ])('%s', async (mimeType, name) => {
      const file = fileOf(10 * KB, mimeType, name);

      const { attachment, error } = await processAttachment(file);

      expect(error).toBeUndefined();
      expect(attachment?.type).toBe('image');
      expect(attachment?.mimeType).toBe(mimeType);
      expect(attachment?.filename).toBe(name);
      expect(attachment?.size).toBe(10 * KB);
      expect(attachment?.data).toBe(
        Buffer.from(new Uint8Array(10 * KB).fill(7)).toString('base64')
      );
      expect(imageLoads).toBe(0);
      expect(HTMLCanvasElement.prototype.toDataURL).not.toHaveBeenCalled();
    });
  });

  describe('re-encoded compressible images keep the MIME type the canvas produced', () => {
    it('labels a large GIF as PNG when the browser falls back to PNG', async () => {
      encoderOutput['image/png'] = `data:image/png;base64,${base64OfKb(300)}`;
      encoderOutput['image/gif'] = encoderOutput['image/png'];

      const { attachment } = await processAttachment(fileOf(600 * KB, 'image/gif', 'big.gif'));

      expect(attachment?.mimeType).toBe('image/png');
      expect(attachment?.filename).toBe('big.gif');
      expect(attachment?.data).toBe(base64OfKb(300));
      expect(attachment?.size).toBeGreaterThan(299 * KB);
    });

    it('keeps the fallback PNG label when JPEG is not smaller', async () => {
      encoderOutput['image/png'] = `data:image/png;base64,${base64OfKb(700)}`;
      encoderOutput['image/webp'] = encoderOutput['image/png'];
      encoderOutput['image/jpeg'] = `data:image/jpeg;base64,${base64OfKb(800)}`;

      const { attachment } = await processAttachment(fileOf(600 * KB, 'image/webp', 'big.webp'));

      expect(attachment?.mimeType).toBe('image/png');
      expect(attachment?.data).toBe(base64OfKb(700));
    });

    it('keeps WebP when the browser can encode it', async () => {
      encoderOutput['image/webp'] = `data:image/webp;base64,${base64OfKb(200)}`;

      const { attachment } = await processAttachment(fileOf(600 * KB, 'image/webp', 'pic.webp'));

      expect(attachment?.mimeType).toBe('image/webp');
    });

    it('switches to JPEG when it is smaller', async () => {
      encoderOutput['image/png'] = `data:image/png;base64,${base64OfKb(900)}`;
      encoderOutput['image/jpeg'] = `data:image/jpeg;base64,${base64OfKb(250)}`;

      const { attachment } = await processAttachment(fileOf(2048 * KB, 'image/png', 'huge.png'));

      expect(attachment?.mimeType).toBe('image/jpeg');
      expect(attachment?.filename).toBe('huge.png');
      expect(attachment?.data).toBe(base64OfKb(250));
    });

    it('re-encodes as PNG when the canvas returns a non-compressible type', async () => {
      encoderOutput['image/webp'] = `data:image/bmp;base64,${base64OfKb(100)}`;
      encoderOutput['image/png'] = `data:image/png;base64,${base64OfKb(120)}`;

      const { attachment } = await processAttachment(fileOf(600 * KB, 'image/webp', 'pic.webp'));

      expect(attachment?.mimeType).toBe('image/png');
      expect(attachment?.data).toBe(base64OfKb(120));
    });

    it('fails cleanly when the canvas cannot encode anything', async () => {
      const { attachment, error } = await processAttachment(
        fileOf(600 * KB, 'image/gif', 'bad.gif')
      );

      expect(attachment).toBeNull();
      expect(error).toBe('Failed to encode image');
    });

    it('rejects a compressible image still over 1MB after compression', async () => {
      encoderOutput['image/png'] = `data:image/png;base64,${base64OfKb(1500)}`;
      encoderOutput['image/jpeg'] = `data:image/jpeg;base64,${base64OfKb(1200)}`;

      const { attachment, error } = await processAttachment(
        fileOf(3072 * KB, 'image/png', 'dense.png')
      );

      expect(attachment).toBeNull();
      expect(error).toMatch(/Image too large after compression \(1200\.0KB\)/);
    });
  });

  describe('non-image and pass-through attachments', () => {
    it.each([
      ['report.pdf', 'application/pdf', 'document', 'application/pdf'],
      [
        'sheet.xlsx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ],
      ['notes.md', 'text/markdown', 'text', 'text/markdown'],
      ['main.ts', '', 'text', 'text/typescript'],
      ['clip.mp3', 'audio/mp3', 'audio', 'audio/mpeg'],
      ['demo.mp4', 'video/mp4', 'video', 'video/mp4'],
      ['photo.heic', 'image/heic', 'image', 'image/heic'],
      ['bitmap.bmp', 'image/bmp', 'image', 'image/bmp'],
    ] as const)(
      'passes %s through without canvas processing',
      async (name, browserMime, expectedType, expectedMime) => {
        const file = fileOf(2 * KB, browserMime, name);

        const { attachment, error } = await processAttachment(file);

        expect(error).toBeUndefined();
        expect(attachment).toMatchObject({
          type: expectedType,
          mimeType: expectedMime,
          filename: name,
          size: 2 * KB,
        });
        expect(attachment?.data).toBe(
          Buffer.from(new Uint8Array(2 * KB).fill(7)).toString('base64')
        );
        expect(imageLoads).toBe(0);
        expect(HTMLCanvasElement.prototype.toDataURL).not.toHaveBeenCalled();
      }
    );

    it('handles empty 0-byte files cleanly', async () => {
      const emptyTxt = new File([], 'empty.txt', { type: 'text/plain' });

      const { attachment, error } = await processAttachment(emptyTxt);

      expect(error).toBeUndefined();
      expect(attachment).toMatchObject({
        type: 'text',
        mimeType: 'text/plain',
        filename: 'empty.txt',
        size: 0,
        data: '',
      });
    });

    it('rejects non-image files over 20 MB', async () => {
      const hugePdf = sparseFile(21 * MB, 'application/pdf', 'huge.pdf');

      const { attachment, error } = await processAttachment(hugePdf);

      expect(attachment).toBeNull();
      expect(error).toBe('File too large (21.0 MB). Maximum size is 20 MB.');
    });

    it('rejects unsupported file types', async () => {
      const binary = fileOf(KB, 'application/x-msdownload', 'setup.exe');

      const { attachment, error } = await processAttachment(binary);

      expect(attachment).toBeNull();
      expect(error).toBe('Unsupported file type');
    });
  });

  describe('processAttachments', () => {
    it('caps attachment count and prefixes errors with the file name', async () => {
      const files = [
        fileOf(KB, 'image/png', 'a.png'),
        fileOf(KB, 'application/x-msdownload', 'b.exe'),
        fileOf(KB, 'application/pdf', 'c.pdf'),
      ];

      const { attachments, errors } = await processAttachments(files, 2);

      expect(attachments.map(att => att.mimeType)).toEqual(['image/png']);
      expect(errors).toEqual([
        'Only the first 2 attachments will be attached.',
        'b.exe: Unsupported file type',
      ]);
    });

    it('enforces the cumulative 50 MB raw cap across existing and newly added files', async () => {
      const files = [
        sparseFile(15 * MB, 'application/pdf', 'first.pdf'),
        sparseFile(10 * MB, 'application/pdf', 'second.pdf'),
        sparseFile(4 * MB, 'text/plain', 'third.txt'),
      ];

      const { attachments, errors } = await processAttachments(files, {
        maxAttachments: 10,
        existingBytes: 30 * MB,
      });

      expect(attachments.map(att => att.filename)).toEqual(['first.pdf', 'third.txt']);
      expect(errors).toEqual(['second.pdf: Total attachment size exceeds 50 MB limit.']);
    });

    it('allows a large image that compresses under the remaining 50 MB budget', async () => {
      encoderOutput['image/png'] = `data:image/png;base64,${base64OfKb(900)}`;
      encoderOutput['image/jpeg'] = `data:image/jpeg;base64,${base64OfKb(200)}`;
      const bigPng = fileOf(2 * MB, 'image/png', 'screenshot.png');

      const { attachments, errors } = await processAttachments([bigPng], {
        maxAttachments: 10,
        existingBytes: 49 * MB,
      });

      expect(errors).toEqual([]);
      expect(attachments).toHaveLength(1);
      expect(attachments[0].mimeType).toBe('image/jpeg');
    });

    it('falls back to MIME type or unnamed file label when a pasted File has an empty name', async () => {
      const unnamedTooLarge = sparseFile(21 * MB, 'application/pdf', '');
      const unnamedOverTotal = sparseFile(15 * MB, 'application/pdf', '');
      const unnamedUnsupported = fileOf(KB, '', '');
      const unnamedCompressedOverTotal = fileOf(600 * KB, 'image/png', '');
      encoderOutput['image/png'] = `data:image/png;base64,${base64OfKb(600)}`;
      encoderOutput['image/jpeg'] = `data:image/jpeg;base64,${base64OfKb(600)}`;

      const { attachments, errors } = await processAttachments(
        [unnamedTooLarge, unnamedOverTotal, unnamedUnsupported, unnamedCompressedOverTotal],
        {
          maxAttachments: 10,
          existingBytes: 50 * MB - 100 * KB,
        }
      );

      expect(attachments).toEqual([]);
      expect(errors).toEqual([
        'application/pdf: File too large (21.0 MB). Maximum size is 20 MB.',
        'application/pdf: Total attachment size exceeds 50 MB limit.',
        'unnamed file: Unsupported file type',
        'image/png: Total attachment size exceeds 50 MB limit.',
      ]);
    });
  });
});
