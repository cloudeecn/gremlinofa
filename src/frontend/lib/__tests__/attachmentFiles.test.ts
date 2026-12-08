import { describe, it, expect } from 'vitest';
import { clipboardAttachmentFiles, pickAttachmentFiles } from '../attachmentFiles';

const png = () => new File(['png'], 'shot.png', { type: 'image/png' });
const pdf = () => new File(['pdf'], 'report.pdf', { type: 'application/pdf' });
const tsNoMime = () => new File(['const x = 1;'], 'app.ts', { type: '' });
const mp3 = () => new File(['audio'], 'clip.mp3', { type: 'audio/mpeg' });
const exe = (name = 'installer.exe') =>
  new File(['bin'], name, { type: 'application/x-msdownload' });

describe('pickAttachmentFiles', () => {
  it('passes supported multi-type files through (including extension fallback)', () => {
    const files = [png(), pdf(), tsNoMime(), mp3()];
    expect(pickAttachmentFiles(files, 0, 10)).toEqual({ files });
  });

  it('drops unsupported files with an error naming them while keeping supported ones', () => {
    const image = png();
    const doc = pdf();
    expect(pickAttachmentFiles([image, doc, exe('malware.exe')], 0, 10)).toEqual({
      files: [image, doc],
      error: 'Unsupported file type: malware.exe',
    });
  });

  it('lists multiple unsupported filenames in the error message', () => {
    const image = png();
    expect(pickAttachmentFiles([image, exe('a.exe'), exe('b.dmg')], 0, 10)).toEqual({
      files: [image],
      error: 'Unsupported file types: a.exe, b.dmg',
    });
  });

  it('rejects a whole batch that would go over the limit', () => {
    expect(pickAttachmentFiles([png(), pdf(), mp3()], 8, 10)).toEqual({
      files: [],
      error: 'Maximum 10 attachments allowed. You can add 2 more.',
    });
  });

  it('does nothing for an empty pick', () => {
    expect(pickAttachmentFiles([], 10, 10)).toEqual({ files: [] });
  });
});

describe('clipboardAttachmentFiles', () => {
  function clipboard(files: File[], items: DataTransferItem[] = []) {
    return { files, items } as unknown as DataTransfer;
  }

  it('takes supported files from the clipboard and ignores unsupported ones', () => {
    const image = png();
    const doc = pdf();
    expect(clipboardAttachmentFiles(clipboard([image, doc, exe()]))).toEqual([image, doc]);
  });

  it('falls back to file items when files is empty, including extension fallback', () => {
    const script = tsNoMime();
    const fileItem = {
      kind: 'file',
      type: '',
      getAsFile: () => script,
    } as DataTransferItem;
    const unsupportedItem = {
      kind: 'file',
      type: 'application/x-msdownload',
      getAsFile: () => exe(),
    } as DataTransferItem;
    const textItem = {
      kind: 'string',
      type: 'text/plain',
      getAsFile: () => null,
    } as DataTransferItem;

    expect(clipboardAttachmentFiles(clipboard([], [textItem, unsupportedItem, fileItem]))).toEqual([
      script,
    ]);
  });

  it('returns nothing for a text-only clipboard', () => {
    expect(clipboardAttachmentFiles(clipboard([]))).toEqual([]);
  });
});
