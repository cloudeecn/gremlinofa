import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OOBEComplete } from '../OOBEComplete';

describe('OOBEComplete', () => {
  const mockCEK = 'ABCDEF1234567890ABCDEF1234567890ABCDEF12345678==';

  const mockClipboard = {
    writeText: vi.fn().mockResolvedValue(undefined),
  };

  const mockReload = vi.fn();

  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const originalLocation = Object.getOwnPropertyDescriptor(window, 'location');

  beforeEach(() => {
    vi.clearAllMocks();
    mockClipboard.writeText.mockResolvedValue(undefined);

    Object.defineProperty(navigator, 'clipboard', {
      value: mockClipboard,
      writable: true,
      configurable: true,
    });

    Object.defineProperty(window, 'location', {
      value: { reload: mockReload },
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

    if (originalLocation) {
      Object.defineProperty(window, 'location', originalLocation);
    }
  });

  describe('rendering - fresh mode', () => {
    it('renders fresh-mode header, CEK, warnings, local storage info, actions, and footer', () => {
      render(<OOBEComplete mode="fresh" cek={mockCEK} storageType="indexeddb" />);

      expect(screen.getByText('Setup Complete!')).toBeInTheDocument();
      expect(screen.getByText('Your workspace is ready to use')).toBeInTheDocument();
      expect(screen.getByText('Your Encryption Key')).toBeInTheDocument();
      expect(screen.getByText(mockCEK)).toBeInTheDocument();
      expect(screen.getByText('Save this key somewhere safe!')).toBeInTheDocument();
      expect(
        screen.getByText(/You'll need it to restore your data on another device/)
      ).toBeInTheDocument();
      expect(screen.getByText('Storage: IndexedDB (Local)')).toBeInTheDocument();
      expect(screen.getByText('Data stored locally in your browser')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Launch App/i })).toBeInTheDocument();
      expect(screen.queryByText('Import Summary')).not.toBeInTheDocument();
      expect(
        screen.getByText('The app will reload to initialize all services')
      ).toBeInTheDocument();
    });

    it.each([
      ['remote' as const, 'Storage: Remote Storage', 'Data synced via remote storage backend'],
      ['server' as const, 'Storage: Remote Backend', 'Server owns storage and runs the backend'],
    ])('displays storage info for %s storageType', (storageType, heading, description) => {
      render(<OOBEComplete mode="fresh" cek={mockCEK} storageType={storageType} />);

      expect(screen.getByText(heading)).toBeInTheDocument();
      expect(screen.getByText(description)).toBeInTheDocument();
    });
  });

  describe('rendering - import mode', () => {
    const importStats = {
      imported: 42,
      skipped: 3,
      errors: [],
    };

    it('renders import header, summary, skipped count, and hides error row when none', () => {
      render(
        <OOBEComplete
          mode="import"
          cek={mockCEK}
          storageType="indexeddb"
          importStats={importStats}
        />
      );

      expect(screen.getByText('Setup Complete!')).toBeInTheDocument();
      expect(screen.getByText('Your data has been imported successfully')).toBeInTheDocument();
      expect(screen.getByText('Import Summary')).toBeInTheDocument();
      expect(screen.getByText('✓ 42 records imported')).toBeInTheDocument();
      expect(screen.getByText('⏭ 3 duplicates skipped')).toBeInTheDocument();
      expect(screen.queryByText(/errors occurred/)).not.toBeInTheDocument();
    });

    it('hides skipped count when zero and displays error count when present', () => {
      const statsWithErrors = {
        imported: 10,
        skipped: 0,
        errors: ['Error 1', 'Error 2'],
      };
      render(
        <OOBEComplete
          mode="import"
          cek={mockCEK}
          storageType="indexeddb"
          importStats={statsWithErrors}
        />
      );

      expect(screen.queryByText(/duplicates skipped/)).not.toBeInTheDocument();
      expect(screen.getByText('⚠ 2 errors occurred')).toBeInTheDocument();
    });
  });

  describe('copy functionality', () => {
    it('copies CEK to clipboard, shows "✓ Copied", and reverts to "Copy" after 2000ms', async () => {
      vi.useFakeTimers();
      try {
        render(<OOBEComplete mode="fresh" cek={mockCEK} storageType="indexeddb" />);

        const copyButton = screen.getByRole('button', { name: 'Copy' });
        await act(async () => {
          fireEvent.click(copyButton);
        });

        expect(mockClipboard.writeText).toHaveBeenCalledWith(mockCEK);
        expect(screen.getByRole('button', { name: '✓ Copied' })).toBeInTheDocument();

        act(() => {
          vi.advanceTimersByTime(2000);
        });

        expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('says so and selects the key when the copy fails', async () => {
      mockClipboard.writeText.mockRejectedValueOnce(new Error('Clipboard error'));

      render(<OOBEComplete mode="fresh" cek={mockCEK} storageType="indexeddb" />);
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
      });

      expect(screen.getByRole('alert')).toHaveTextContent(/Couldn.t copy automatically/);
      expect(screen.queryByRole('button', { name: '✓ Copied' })).not.toBeInTheDocument();
      expect(window.getSelection()?.toString()).toBe(mockCEK);
    });
  });

  describe('launch app functionality', () => {
    it('reloads the page when Launch App is clicked', () => {
      render(<OOBEComplete mode="fresh" cek={mockCEK} storageType="indexeddb" />);

      fireEvent.click(screen.getByRole('button', { name: /Launch App/i }));

      expect(mockReload).toHaveBeenCalled();
    });
  });
});
