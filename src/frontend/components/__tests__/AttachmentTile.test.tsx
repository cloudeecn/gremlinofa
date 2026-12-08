import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MessageAttachment } from '../../../shared/protocol/types';
import AttachmentTile from '../AttachmentTile';

const pngAttachment: MessageAttachment = {
  id: 'att_img',
  type: 'image',
  mimeType: 'image/png',
  data: 'AAAA',
  filename: 'chart.png',
  size: 1200,
};

const pdfAttachment: MessageAttachment = {
  id: 'att_pdf',
  type: 'document',
  mimeType: 'application/pdf',
  data: 'JVBERi0=',
  filename: 'quarterly-report.pdf',
  size: 2 * 1024 * 1024,
};

const heicAttachment: MessageAttachment = {
  id: 'att_heic',
  type: 'image',
  mimeType: 'image/heic',
  data: 'AAAA',
  filename: 'iphone-photo.heic',
  size: 4096,
};

describe('AttachmentTile', () => {
  it('renders an image thumbnail in composer variant and fires onRemove', () => {
    const onRemove = vi.fn();
    render(<AttachmentTile attachment={pngAttachment} variant="composer" onRemove={onRemove} />);

    const img = screen.getByAltText('chart.png');
    expect(img).toHaveAttribute('src', 'data:image/png;base64,AAAA');

    fireEvent.click(screen.getByRole('button', { name: 'Remove attachment' }));
    expect(onRemove).toHaveBeenCalledWith('att_img');
  });

  it('falls back to a file card when an image fails to decode', () => {
    render(<AttachmentTile attachment={pngAttachment} variant="composer" onRemove={vi.fn()} />);

    const img = screen.getByAltText('chart.png');
    fireEvent.error(img);

    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByText('PNG')).toBeInTheDocument();
    expect(screen.getByText('chart.png')).toBeInTheDocument();
    expect(screen.getByText('1.2 KB')).toBeInTheDocument();
  });

  it('renders a non-image file card with icon, extension badge, filename, and size', () => {
    render(<AttachmentTile attachment={pdfAttachment} variant="composer" onRemove={vi.fn()} />);

    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByText('📄')).toBeInTheDocument();
    expect(screen.getByText('PDF')).toBeInTheDocument();
    expect(screen.getByText('quarterly-report.pdf')).toBeInTheDocument();
    expect(screen.getByText('2.0 MB')).toBeInTheDocument();
  });

  it('renders unpreviewable images (HEIC) as file cards rather than img tags', () => {
    render(<AttachmentTile attachment={heicAttachment} variant="bubble" onClick={vi.fn()} />);

    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.getByText('HEIC')).toBeInTheDocument();
    expect(screen.getByText('iphone-photo.heic')).toBeInTheDocument();
    expect(screen.getByText('4.0 KB')).toBeInTheDocument();
  });

  it('fires onClick for clickable bubble tiles', () => {
    const onClick = vi.fn();
    render(<AttachmentTile attachment={pdfAttachment} variant="bubble" onClick={onClick} />);

    fireEvent.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('renders manager variant without nested buttons for both images and non-images', () => {
    const { rerender } = render(<AttachmentTile attachment={pngAttachment} variant="manager" />);
    expect(screen.getByAltText('chart.png')).toHaveAttribute('loading', 'lazy');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    rerender(<AttachmentTile attachment={pdfAttachment} variant="manager" />);
    expect(screen.getByText('PDF')).toBeInTheDocument();
    expect(screen.getByText('quarterly-report.pdf')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('derives fallback filename and size for legacy attachments missing metadata', () => {
    const legacyAttachment: MessageAttachment = {
      id: 'att_legacy',
      type: 'document',
      mimeType: 'application/pdf',
      data: 'AAAA',
    };
    render(<AttachmentTile attachment={legacyAttachment} variant="composer" />);

    expect(screen.getByText('att_legacy.pdf')).toBeInTheDocument();
    expect(screen.getByText('3 B')).toBeInTheDocument();
  });
});
