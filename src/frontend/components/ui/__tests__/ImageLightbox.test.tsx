import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ImageLightbox from '../ImageLightbox';

describe('ImageLightbox', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let createObjectURLMock: ReturnType<typeof vi.fn>;
  let revokeObjectURLMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    createObjectURLMock = vi.fn(() => 'blob:mock-download-url');
    revokeObjectURLMock = vi.fn();
    URL.createObjectURL = createObjectURLMock as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeObjectURLMock as unknown as typeof URL.revokeObjectURL;
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('uses application/octet-stream for the download Blob, sets rel, and revokes on unmount', () => {
    const { unmount } = render(
      <ImageLightbox
        src="data:image/png;base64,AAAA"
        alt="Diagram"
        filename="diagram.png"
        onClose={vi.fn()}
      />
    );

    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob;
    expect(createdBlob).toBeInstanceOf(Blob);
    expect(createdBlob.type).toBe('application/octet-stream');

    const downloadLink = screen.getByRole('link', { name: 'Download' });
    expect(downloadLink).toHaveAttribute('href', 'blob:mock-download-url');
    expect(downloadLink).toHaveAttribute('download', 'diagram.png');
    expect(downloadLink).toHaveAttribute('rel', 'noopener noreferrer');

    unmount();
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:mock-download-url');
  });

  it('neutralizes non-raster data URLs to application/octet-stream on the download Blob', () => {
    const svgBase64 = Buffer.from('<svg onload="alert(1)"/>', 'utf8').toString('base64');
    render(
      <ImageLightbox
        src={`data:image/svg+xml;base64,${svgBase64}`}
        alt="Vector"
        onClose={vi.fn()}
      />
    );

    const createdBlob = createObjectURLMock.mock.calls[0][0] as Blob;
    expect(createdBlob.type).toBe('application/octet-stream');
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'image.svg');
  });

  it('derives fallback download filename from data URL MIME type and supports regular URLs', () => {
    const { rerender } = render(
      <ImageLightbox src="data:image/jpeg;base64,AAAA" onClose={vi.fn()} />
    );
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'image.jpg');

    rerender(<ImageLightbox src="https://example.com/photo.png" onClose={vi.fn()} />);
    const downloadLink = screen.getByRole('link', { name: 'Download' });
    expect(downloadLink).toHaveAttribute('href', 'https://example.com/photo.png');
    expect(downloadLink).toHaveAttribute('download', 'image');
    expect(downloadLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('closes on Escape, Close button, and backdrop click', () => {
    const onClose = vi.fn();
    render(<ImageLightbox src="data:image/png;base64,AAAA" alt="Photo" onClose={onClose} />);

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('dialog', { name: 'Photo' }));

    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
