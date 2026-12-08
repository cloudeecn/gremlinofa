import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MessageAttachment } from '../../../../shared/protocol/types';
import AttachmentPreviewModal from '../AttachmentPreviewModal';

const mockCopyText = vi.hoisted(() => vi.fn().mockResolvedValue(true));
vi.mock('../../../lib/clipboard', () => ({
  copyText: mockCopyText,
}));

const encodeBase64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('AttachmentPreviewModal', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let createObjectURLMock: ReturnType<typeof vi.fn>;
  let revokeObjectURLMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    createObjectURLMock = vi.fn(() => 'blob:mock-preview-url');
    revokeObjectURLMock = vi.fn();
    URL.createObjectURL = createObjectURLMock as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeObjectURLMock as unknown as typeof URL.revokeObjectURL;
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('creates a Blob URL on mount and revokes it on unmount', () => {
    const attachment: MessageAttachment = {
      id: 'att_1',
      type: 'document',
      mimeType: 'application/pdf',
      data: encodeBase64('%PDF-1.4'),
      filename: 'spec.pdf',
      size: 8,
    };

    const { unmount } = render(
      <AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />
    );

    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob;
    expect(createdBlob).toBeInstanceOf(Blob);
    expect(createdBlob.type).toBe('application/pdf');
    expect(revokeObjectURLMock).not.toHaveBeenCalled();

    unmount();
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:mock-preview-url');
  });

  it('renders text attachments in a safe <pre> with Copy and Download controls', async () => {
    const htmlPayload = '<script>alert("xss")</script>\nHello UTF-8 🚀';
    const attachment: MessageAttachment = {
      id: 'att_txt',
      type: 'text',
      mimeType: 'text/html',
      data: encodeBase64(htmlPayload),
      filename: 'page.html',
      size: Buffer.byteLength(htmlPayload, 'utf8'),
    };

    const { container } = render(
      <AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />
    );

    const pre = container.querySelector('pre');
    expect(pre).toBeInTheDocument();
    expect(pre?.textContent).toBe(htmlPayload);
    // Script must be plain escaped text inside <pre>, never an executable element.
    expect(container.querySelector('script')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Copy text' }));
    expect(mockCopyText).toHaveBeenCalledWith(htmlPayload);

    const downloadLink = screen.getByRole('link', { name: 'Download' });
    expect(downloadLink).toHaveAttribute('href', 'blob:mock-preview-url');
    expect(downloadLink).toHaveAttribute('download', 'page.html');
    expect(downloadLink).toHaveAttribute('rel', 'noopener noreferrer');

    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob;
    expect(createdBlob.type).toBe('application/octet-stream');
  });

  it('uses application/octet-stream for SVG download blobs so scripts cannot run on-origin', () => {
    const svgPayload = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
    const attachment: MessageAttachment = {
      id: 'att_svg',
      type: 'text',
      mimeType: 'image/svg+xml',
      data: encodeBase64(svgPayload),
      filename: 'diagram.svg',
      size: Buffer.byteLength(svgPayload, 'utf8'),
    };

    render(<AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />);

    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob;
    expect(createdBlob.type).toBe('application/octet-stream');
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
      'rel',
      'noopener noreferrer'
    );
  });

  it('does not treat text attachments with application/pdf MIME as inline PDFs', () => {
    const attachment: MessageAttachment = {
      id: 'att_fake_pdf',
      type: 'text',
      mimeType: 'application/pdf',
      data: encodeBase64('not a real pdf'),
      filename: 'spoof.pdf',
      size: 14,
    };

    render(<AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />);

    expect(screen.queryByRole('link', { name: 'Open in new tab' })).not.toBeInTheDocument();
    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob;
    expect(createdBlob.type).toBe('application/octet-stream');
  });

  it('renders audio controls for audio attachments', () => {
    const attachment: MessageAttachment = {
      id: 'att_audio',
      type: 'audio',
      mimeType: 'audio/mpeg',
      data: encodeBase64('ID3'),
      filename: 'voice.mp3',
      size: 3,
    };

    const { container } = render(
      <AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />
    );

    const audio = container.querySelector('audio');
    expect(audio).toBeInTheDocument();
    expect(audio).toHaveAttribute('controls');
    expect(audio).toHaveAttribute('src', 'blob:mock-preview-url');
    expect((createObjectURLMock.mock.calls[0][0] as Blob).type).toBe('audio/mpeg');
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'voice.mp3');
  });

  it('renders video controls for video attachments', () => {
    const attachment: MessageAttachment = {
      id: 'att_video',
      type: 'video',
      mimeType: 'video/mp4',
      data: encodeBase64('ftyp'),
      filename: 'clip.mp4',
      size: 4,
    };

    const { container } = render(
      <AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />
    );

    const video = container.querySelector('video');
    expect(video).toBeInTheDocument();
    expect(video).toHaveAttribute('controls');
    expect(video).toHaveAttribute('src', 'blob:mock-preview-url');
    expect((createObjectURLMock.mock.calls[0][0] as Blob).type).toBe('video/mp4');
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'clip.mp4');
  });

  it('offers Open in new tab and Download for PDFs including parameterized MIME types', () => {
    const attachment: MessageAttachment = {
      id: 'att_pdf',
      type: 'document',
      mimeType: 'application/pdf; charset=binary',
      data: encodeBase64('%PDF-1.7'),
      filename: 'manual.pdf',
      size: 8,
    };

    render(<AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />);

    expect((createObjectURLMock.mock.calls[0][0] as Blob).type).toBe('application/pdf');
    const openLink = screen.getByRole('link', { name: 'Open in new tab' });
    expect(openLink).toHaveAttribute('href', 'blob:mock-preview-url');
    expect(openLink).toHaveAttribute('target', '_blank');
    expect(openLink).toHaveAttribute('rel', 'noopener noreferrer');

    const downloadLink = screen.getByRole('link', { name: 'Download' });
    expect(downloadLink).toHaveAttribute('download', 'manual.pdf');
    expect(downloadLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('shows file info summary and Download with octet-stream Blob for non-PDF documents', () => {
    const attachment: MessageAttachment = {
      id: 'att_docx',
      type: 'document',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: encodeBase64('PK'),
      filename: 'proposal.docx',
      size: 2048,
    };

    render(<AttachmentPreviewModal attachment={attachment} onClose={vi.fn()} />);

    expect((createObjectURLMock.mock.calls[0][0] as Blob).type).toBe('application/octet-stream');
    expect(screen.getByText('Preview is not available for this file type.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open in new tab' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
      'download',
      'proposal.docx'
    );
  });

  it('closes on Escape and Close button click', () => {
    const onClose = vi.fn();
    const attachment: MessageAttachment = {
      id: 'att_txt',
      type: 'text',
      mimeType: 'text/plain',
      data: encodeBase64('hello'),
      filename: 'hello.txt',
      size: 5,
    };

    render(<AttachmentPreviewModal attachment={attachment} onClose={onClose} />);

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
