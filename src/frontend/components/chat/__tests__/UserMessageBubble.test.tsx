import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import UserMessageBubble from '../UserMessageBubble';
import { formatTimestamp } from '../../../lib/messageFormatters';
import type { Message, MessageAttachment } from '../../../../shared/protocol/types';
import type { UserMessageBubbleProps } from '../types';

/** The info bar hides its action buttons until the trigger row is clicked. */
function expandInfoBar() {
  fireEvent.click(screen.getByRole('button', { name: 'Message details' }));
}

vi.mock('../../../lib/alerts', () => ({
  showAlert: vi.fn(),
}));

const mockClipboard = {
  writeText: vi.fn(),
};
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function createMessage(overrides: Partial<Message<unknown>> = {}): Message<unknown> {
  return {
    id: 'msg_user_123',
    role: 'user',
    content: {
      type: 'text',
      content: 'Test message content',
    },
    timestamp: new Date('2024-01-01T12:00:00Z'),
    ...overrides,
  };
}

function createProps(overrides: Partial<UserMessageBubbleProps> = {}): UserMessageBubbleProps {
  return {
    message: createMessage(),
    attachments: [],
    onAction: vi.fn(),
    ...overrides,
  };
}

describe('UserMessageBubble', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClipboard.writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: mockClipboard,
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  describe('Basic Rendering', () => {
    it('renders right-aligned blue bubble with max 90% width, message text, and formatted timestamp', () => {
      const timestamp = new Date('2024-01-01T12:00:00Z');
      const props = createProps({
        message: createMessage({
          content: { type: 'text', content: 'Hello, world!' },
          timestamp,
        }),
      });
      const { container } = render(<UserMessageBubble {...props} />);

      const bubble = container.querySelector('.bg-blue-600');
      expect(bubble).toBeInTheDocument();
      expect(bubble).toHaveClass('text-white', 'rounded-2xl', 'max-w-[90%]');
      expect(container.querySelector('.flex-col.items-end')).toBeInTheDocument();
      expect(screen.getByText('Hello, world!')).toBeInTheDocument();
      expect(screen.getByText(formatTimestamp(timestamp))).toBeInTheDocument();
    });

    it('strips metadata from displayed content', () => {
      const props = createProps({
        message: createMessage({
          content: {
            type: 'text',
            content: '<metadata><timestamp>2024-01-01</timestamp></metadata>Hello!',
          },
        }),
      });
      render(<UserMessageBubble {...props} />);

      expect(screen.getByText('Hello!')).toBeInTheDocument();
      expect(screen.queryByText('<metadata>')).not.toBeInTheDocument();
    });
  });

  describe('Attachments', () => {
    it('renders attachment thumbnails when present', () => {
      const attachments: MessageAttachment[] = [
        { id: 'att_1', type: 'image', mimeType: 'image/jpeg', data: 'base64data1' },
        { id: 'att_2', type: 'image', mimeType: 'image/png', data: 'base64data2' },
      ];

      const props = createProps({ attachments });
      const { container } = render(<UserMessageBubble {...props} />);

      const images = container.querySelectorAll('img');
      expect(images).toHaveLength(2);
      expect(images[0]).toHaveAttribute('src', 'data:image/jpeg;base64,base64data1');
      expect(images[1]).toHaveAttribute('src', 'data:image/png;base64,base64data2');
    });

    it('renders no thumbnails when attachments is empty', () => {
      const props = createProps({ attachments: [] });
      const { container } = render(<UserMessageBubble {...props} />);

      const images = container.querySelectorAll('img');
      expect(images).toHaveLength(0);
    });

    it('opens ImageLightbox with download action for images and AttachmentPreviewModal for non-image files', () => {
      const originalCreateObjectURL = URL.createObjectURL;
      const originalRevokeObjectURL = URL.revokeObjectURL;
      URL.createObjectURL = vi.fn(() => 'blob:mock-url');
      URL.revokeObjectURL = vi.fn();

      try {
        const attachments: MessageAttachment[] = [
          {
            id: 'att_img',
            type: 'image',
            mimeType: 'image/png',
            data: 'AAAA',
            filename: 'diagram.png',
            size: 3,
          },
          {
            id: 'att_txt',
            type: 'text',
            mimeType: 'text/plain',
            data: Buffer.from('hello from file', 'utf8').toString('base64'),
            filename: 'notes.txt',
            size: 15,
          },
        ];

        render(<UserMessageBubble {...createProps({ attachments })} />);

        // Clicking image opens ImageLightbox with filename and Download link
        fireEvent.click(screen.getByAltText('diagram.png'));
        expect(screen.getByRole('dialog', { name: 'diagram.png' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute(
          'download',
          'diagram.png'
        );
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('dialog', { name: 'diagram.png' })).not.toBeInTheDocument();

        // Clicking non-image file chip opens AttachmentPreviewModal
        fireEvent.click(screen.getByText('notes.txt'));
        expect(screen.getByRole('dialog', { name: 'notes.txt' })).toBeInTheDocument();
        expect(screen.getByText('hello from file')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('dialog', { name: 'notes.txt' })).not.toBeInTheDocument();
      } finally {
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
      }
    });
  });

  describe('Action Buttons', () => {
    it('keeps Copy and Edit on the trigger row and Fork behind it', () => {
      render(<UserMessageBubble {...createProps()} />);
      expect(screen.getByTitle('Copy message')).toBeInTheDocument();
      expect(screen.getByTitle('Edit message')).toBeInTheDocument();
      expect(screen.queryByTitle('Fork chat from here')).not.toBeInTheDocument();
      expandInfoBar();
      expect(screen.getByTitle('Fork chat from here')).toBeInTheDocument();
    });

    it('offers only the actions the list supports', () => {
      render(<UserMessageBubble {...createProps({ actions: new Set(['rollback'] as const) })} />);
      expandInfoBar();
      expect(screen.queryByTitle('Edit message')).not.toBeInTheDocument();
      expect(screen.queryByTitle('Fork chat from here')).not.toBeInTheDocument();
      expect(screen.getByTitle('Copy message')).toBeInTheDocument();
    });

    it('Edit button triggers onAction with edit action', () => {
      const onAction = vi.fn();
      const props = createProps({
        message: createMessage({ id: 'msg_user_456' }),
        onAction,
      });
      render(<UserMessageBubble {...props} />);
      expandInfoBar();

      fireEvent.click(screen.getByTitle('Edit message'));

      expect(onAction).toHaveBeenCalledWith('edit', 'msg_user_456');
    });

    it('Fork button triggers onAction with fork action', () => {
      const onAction = vi.fn();
      const props = createProps({
        message: createMessage({ id: 'msg_user_789' }),
        onAction,
      });
      render(<UserMessageBubble {...props} />);
      expandInfoBar();

      fireEvent.click(screen.getByTitle('Fork chat from here'));

      expect(onAction).toHaveBeenCalledWith('fork', 'msg_user_789');
    });

    it('Copy button copies message text to clipboard', async () => {
      const props = createProps({
        message: createMessage({
          content: { type: 'text', content: 'Copy this text' },
        }),
      });
      render(<UserMessageBubble {...props} />);

      await act(async () => {
        fireEvent.click(screen.getByTitle('Copy message'));
      });

      expect(mockClipboard.writeText).toHaveBeenCalledWith('Copy this text');
      expect(screen.getByTitle('Copied')).toHaveTextContent('✓');
    });
  });

  describe('Injected Files', () => {
    it('renders injected file paths as expandable bars below the bubble', () => {
      const props = createProps({
        message: createMessage({
          content: {
            type: 'text',
            content: 'Analyze these',
            renderingContent: [
              {
                category: 'text',
                blocks: [{ type: 'text', text: 'Analyze these' }],
              },
              {
                category: 'backstage',
                blocks: [
                  { type: 'injected_file', path: 'src/foo/bar.ts', content: 'const bar = 1;' },
                  { type: 'injected_file', path: 'src/baz/qux.ts', content: 'const qux = 2;' },
                ],
              },
            ],
          },
        }),
      });
      render(<UserMessageBubble {...props} />);

      expect(screen.getByText('Analyze these')).toBeInTheDocument();
      expect(screen.getByText('src/foo/bar.ts')).toBeInTheDocument();
      expect(screen.getByText('src/baz/qux.ts')).toBeInTheDocument();
    });

    it('splits file bars around the bubble on the text group', () => {
      const props = createProps({
        message: createMessage({
          content: {
            type: 'text',
            content: 'Analyze these',
            renderingContent: [
              {
                category: 'backstage',
                blocks: [{ type: 'injected_file', path: 'lead.ts', content: 'const a = 1;' }],
              },
              { category: 'text', blocks: [{ type: 'text', text: 'Analyze these' }] },
              {
                category: 'backstage',
                blocks: [{ type: 'injected_file', path: 'trail.ts', content: 'const b = 2;' }],
              },
            ],
          },
        }),
      });
      const { container } = render(<UserMessageBubble {...props} />);

      const rendered = container.textContent ?? '';
      expect(rendered.indexOf('lead.ts')).toBeLessThan(rendered.indexOf('Analyze these'));
      expect(rendered.indexOf('trail.ts')).toBeGreaterThan(rendered.indexOf('Analyze these'));
    });

    it('renders an inject-only message as bars on both sides with no bubble', () => {
      const props = createProps({
        message: createMessage({
          content: {
            type: 'text',
            content: '',
            renderingContent: [
              {
                category: 'backstage',
                blocks: [{ type: 'injected_file', path: 'lead.ts', content: 'const a = 1;' }],
              },
              { category: 'text', blocks: [] },
              {
                category: 'backstage',
                blocks: [{ type: 'injected_file', path: 'trail.ts', content: 'const b = 2;' }],
              },
            ],
          },
        }),
      });
      const { container } = render(<UserMessageBubble {...props} />);

      expect(container.querySelector('.bg-blue-600')).toBeNull();
      const rendered = container.textContent ?? '';
      expect(rendered.indexOf('lead.ts')).toBeLessThan(rendered.indexOf('trail.ts'));
      expect(container.querySelector('.mt-1.w-full')?.textContent).toContain('trail.ts');
      expect(container.querySelector('.mb-1.w-full')?.textContent).toContain('lead.ts');
    });

    it('does not render file bars when no injected files present', () => {
      const props = createProps({
        message: createMessage({
          content: {
            type: 'text',
            content: 'Plain message',
            renderingContent: [
              {
                category: 'text',
                blocks: [{ type: 'text', text: 'Plain message' }],
              },
            ],
          },
        }),
      });
      const { container } = render(<UserMessageBubble {...props} />);

      expect(screen.getByText('Plain message')).toBeInTheDocument();
      expect(container.querySelector('.space-y-1')).not.toBeInTheDocument();
    });

    it('shows error styling for failed file injections', () => {
      const props = createProps({
        message: createMessage({
          content: {
            type: 'text',
            content: 'Check this',
            renderingContent: [
              {
                category: 'text',
                blocks: [{ type: 'text', text: 'Check this' }],
              },
              {
                category: 'backstage',
                blocks: [
                  {
                    type: 'injected_file',
                    path: 'missing.ts',
                    content: 'File not found',
                    error: true,
                  },
                ],
              },
            ],
          },
        }),
      });
      const { container } = render(<UserMessageBubble {...props} />);

      expect(screen.getByText('missing.ts')).toBeInTheDocument();
      expect(container.querySelector('.border-red-200')).toBeInTheDocument();
    });
  });

  describe('attachment placeholders', () => {
    it('reserves a tile per attachment while they load', () => {
      render(
        <UserMessageBubble {...createProps({ attachments: [], loadingAttachmentCount: 2 })} />
      );

      expect(screen.getAllByTestId('attachment-placeholder')).toHaveLength(2);
      expect(screen.queryByAltText('Attachment')).not.toBeInTheDocument();
    });

    it('shows the images and no placeholders once loaded', () => {
      const attachments: MessageAttachment[] = [
        { id: 'att_1', type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ];
      render(<UserMessageBubble {...createProps({ attachments, loadingAttachmentCount: 0 })} />);

      expect(screen.getByAltText('Attachment')).toBeInTheDocument();
      expect(screen.queryByTestId('attachment-placeholder')).not.toBeInTheDocument();
    });
  });
});
