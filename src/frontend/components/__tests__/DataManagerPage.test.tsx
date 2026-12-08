import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { StorageConfig } from '../../lib/localStorageBoot';

// Stable identities: the page re-runs effects and re-reads the loop snapshot on change
const harness = vi.hoisted(() => ({
  isMobile: false,
  activeLoops: [] as Array<{ loopId: string }>,
  storageConfig: { type: 'local' } as StorageConfig | null,
  copyText: vi.fn(async (_text: string) => true),
  showAlert: vi.fn(async () => {}),
  showDestructiveConfirm: vi.fn(async () => true),
  clearCek: vi.fn(async () => {}),
  importProjectBundle: vi.fn(async (_json: string) => ({ projectName: 'Imported Project' })),
  clearAllDrafts: vi.fn(),
  clearCachedCEK: vi.fn(),
  clearStorageConfig: vi.fn(),
  app: {
    handleExport: vi.fn(),
    handleImport: vi.fn(),
    handleMigrate: vi.fn(),
    purgeAllData: vi.fn(),
    cek: 'cek_test' as string | null,
    isCEKBase32: true as boolean | null,
    convertCEKToBase32: vi.fn(),
    handleCompressMessages: vi.fn(),
    clearAllModelsCache: vi.fn(),
    storageQuota: null as { usage: number; quota: number } | null,
    refreshStorageQuota: vi.fn(),
    refreshProjects: vi.fn(),
  },
}));

vi.mock('../../hooks/useApp', () => ({ useApp: () => harness.app }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => harness.isMobile }));
vi.mock('../../client', () => ({
  gremlinClient: {
    clearCek: () => harness.clearCek(),
    importProjectBundle: (json: string) => harness.importProjectBundle(json),
  },
  activeLoopsStore: {
    subscribe: () => () => {},
    getSnapshot: () => harness.activeLoops,
  },
}));
vi.mock('../../lib/alerts', () => ({
  showAlert: (...args: unknown[]) => harness.showAlert(...(args as [])),
  showDestructiveConfirm: (...args: unknown[]) => harness.showDestructiveConfirm(...(args as [])),
}));
vi.mock('../../lib/clipboard', () => ({
  copyText: (text: string) => harness.copyText(text),
}));
vi.mock('../../lib/localStorageBoot', () => ({
  getStorageConfig: () => harness.storageConfig,
  clearCachedCEK: () => harness.clearCachedCEK(),
  clearStorageConfig: () => harness.clearStorageConfig(),
}));
vi.mock('../../hooks/useDraftPersistence', () => ({
  clearAllDrafts: () => harness.clearAllDrafts(),
}));
vi.mock('../ImportDataModal', () => ({
  ImportDataModal: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
    isOpen ? (
      <div data-testid="import-data-modal">
        <button onClick={onClose}>Close Import</button>
      </div>
    ) : null,
}));
vi.mock('../AdminRecordEditorModal', () => ({
  default: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
    isOpen ? (
      <div data-testid="record-editor-modal">
        <button onClick={onClose}>Close Editor</button>
      </div>
    ) : null,
}));

import DataManagerPage from '../DataManagerPage';

const originalLocation = Object.getOwnPropertyDescriptor(window, 'location');

function renderPage(onMenuPress?: () => void) {
  return render(
    <MemoryRouter initialEntries={['/data']}>
      <Routes>
        <Route path="/data" element={<DataManagerPage onMenuPress={onMenuPress} />} />
        <Route path="/" element={<div>Home page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

function queryButtonByName(name: string | RegExp): HTMLButtonElement | null {
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(btn => {
      const text = btn.textContent?.trim() ?? '';
      return typeof name === 'string' ? text === name : name.test(text);
    }) ?? null
  );
}

function buttonByName(name: string | RegExp): HTMLButtonElement {
  const found = queryButtonByName(name);
  if (!found) throw new Error(`No button matching ${String(name)}`);
  return found;
}

describe('DataManagerPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.isMobile = false;
    harness.activeLoops = [];
    harness.storageConfig = { type: 'local' };
    harness.copyText.mockResolvedValue(true);
    harness.showAlert.mockResolvedValue(undefined);
    harness.showDestructiveConfirm.mockResolvedValue(true);
    harness.clearCek.mockResolvedValue(undefined);
    harness.importProjectBundle.mockResolvedValue({ projectName: 'Imported Project' });
    harness.app.cek = 'cek_test';
    harness.app.isCEKBase32 = true;
    harness.app.storageQuota = null;
    harness.app.handleExport.mockResolvedValue(undefined);
    harness.app.convertCEKToBase32.mockResolvedValue('cek_base32_converted');
    harness.app.handleCompressMessages.mockResolvedValue({
      total: 10,
      compressed: 4,
      skipped: 5,
      errors: 1,
    });
    harness.app.clearAllModelsCache.mockResolvedValue(undefined);
    harness.app.purgeAllData.mockResolvedValue(undefined);
    harness.app.refreshProjects.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalLocation) {
      Object.defineProperty(window, 'location', originalLocation);
    }
  });

  describe('header', () => {
    it('links home from the upper right', () => {
      renderPage(vi.fn());
      expect(screen.queryByLabelText('Open menu')).toBeNull();

      fireEvent.click(screen.getByLabelText('Home'));
      expect(screen.getByText('Home page')).toBeInTheDocument();
    });

    it('keeps ☰ on the left and Home on the right on a phone', () => {
      harness.isMobile = true;
      const onMenuPress = vi.fn();
      renderPage(onMenuPress);

      fireEvent.click(screen.getByLabelText('Open menu'));
      expect(onMenuPress).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('Home')).toHaveAttribute('href', '/');
    });
  });

  describe('encryption key, storage mode, and quota', () => {
    it('displays CEK, copies it with confirmation, and falls back to selection on copy failure', async () => {
      renderPage();
      const input = screen.getByLabelText('Encryption key') as HTMLInputElement;
      expect(input.value).toBe('cek_test');
      expect(harness.app.refreshStorageQuota).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.click(buttonByName('Copy'));
      });
      expect(harness.copyText).toHaveBeenCalledWith('cek_test');
      expect(harness.showAlert).toHaveBeenCalledWith(
        'Copied',
        'Encryption key copied to clipboard!'
      );

      harness.copyText.mockResolvedValueOnce(false);
      const selectSpy = vi.spyOn(input, 'select');
      await act(async () => {
        fireEvent.click(buttonByName('Copy'));
      });
      expect(selectSpy).toHaveBeenCalled();
      expect(harness.showAlert).toHaveBeenCalledWith(
        'Copy failed',
        expect.stringContaining('browser blocked clipboard access')
      );
    });

    it('offers base32 conversion when CEK is base64 and updates displayed key', async () => {
      harness.app.isCEKBase32 = false;
      renderPage();

      await act(async () => {
        fireEvent.click(buttonByName(/Convert to base32 format/));
      });

      expect(harness.app.convertCEKToBase32).toHaveBeenCalledTimes(1);
      expect((screen.getByLabelText('Encryption key') as HTMLInputElement).value).toBe(
        'cek_base32_converted'
      );
      expect(harness.showAlert).toHaveBeenCalledWith(
        'Success',
        'Encryption key converted to base32 format!'
      );
    });

    it.each([
      [{ type: 'local' as const }, 'IndexedDB (Local)'],
      [
        {
          type: 'remote' as const,
          baseUrl: 'https://sync.example.com',
          password: '',
          userId: 'u1',
        },
        'Remote Storage (https://sync.example.com)',
      ],
      [
        { type: 'server' as const, wsUrl: 'wss://gremlin.example.com' },
        'Remote Backend (wss://gremlin.example.com)',
      ],
    ])('shows storage mode indicator and quota for %o', (config, expectedText) => {
      harness.storageConfig = config;
      harness.app.storageQuota = { usage: 1024 * 1024, quota: 100 * 1024 * 1024 };
      renderPage();

      expect(screen.getByText(expectedText)).toBeInTheDocument();
      expect(screen.getByText(/Storage Used:/)).toBeInTheDocument();
    });
  });

  describe('export, import, compression, modals, and cache', () => {
    it('tracks export progress while exporting and re-enables on completion', async () => {
      let finishExport!: () => void;
      harness.app.handleExport.mockImplementation(
        (onProgress: (count: number) => void) =>
          new Promise<void>(resolve => {
            onProgress(12);
            finishExport = resolve;
          })
      );
      renderPage();

      await act(async () => {
        fireEvent.click(buttonByName(/Export All Data/));
      });
      expect(buttonByName(/Exporting\.\.\. 12 entries/)).toBeDisabled();

      await act(async () => {
        finishExport();
      });
      expect(buttonByName(/Export All Data/)).toBeEnabled();
    });

    it('opens ImportDataModal when idle and disables import when loops are running', () => {
      const { unmount } = renderPage();
      fireEvent.click(buttonByName(/Import Data/));
      expect(screen.getByTestId('import-data-modal')).toBeInTheDocument();
      fireEvent.click(buttonByName('Close Import'));
      expect(screen.queryByTestId('import-data-modal')).toBeNull();
      unmount();

      harness.activeLoops = [{ loopId: 'loop_1' }];
      renderPage();
      expect(buttonByName(/Import Data/)).toBeDisabled();
      expect(screen.getByText(/Stop all running loops before importing/)).toBeInTheDocument();
    });

    it('imports a project bundle from .json and reports success or failure', async () => {
      const { container } = renderPage();
      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;

      const goodFile = new File(['{"name":"Alpha"}'], 'alpha.gremlin.json', {
        type: 'application/json',
      });
      Object.defineProperty(goodFile, 'text', { value: async () => '{"name":"Alpha"}' });
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [goodFile] } });
      });

      expect(harness.importProjectBundle).toHaveBeenCalledWith('{"name":"Alpha"}');
      expect(harness.app.refreshProjects).toHaveBeenCalledTimes(1);
      expect(harness.showAlert).toHaveBeenCalledWith(
        'Imported',
        'Project "Imported Project" created.'
      );

      harness.importProjectBundle.mockRejectedValueOnce(new Error('Invalid bundle'));
      const badFile = new File(['bad'], 'bad.json', { type: 'application/json' });
      Object.defineProperty(badFile, 'text', { value: async () => 'bad' });
      await act(async () => {
        fireEvent.change(fileInput, { target: { files: [badFile] } });
      });
      expect(harness.showAlert).toHaveBeenCalledWith('Import Failed', 'Invalid bundle');
    });

    it('compresses messages, displays summary, clears model cache, and opens record editor', async () => {
      renderPage();

      await act(async () => {
        fireEvent.click(buttonByName(/Compress All Messages/));
      });
      expect(
        screen.getByText(/Compressed 4 messages, skipped 5 \(already compressed\), 1 errors/)
      ).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(buttonByName('Clear Model Cache'));
      });
      expect(harness.app.clearAllModelsCache).toHaveBeenCalledTimes(1);
      expect(harness.showAlert).toHaveBeenCalledWith(
        'Done',
        'Model cache cleared. Models will be re-fetched on next use.'
      );

      fireEvent.click(buttonByName(/Open Record Editor/));
      expect(screen.getByTestId('record-editor-modal')).toBeInTheDocument();
    });
  });

  describe('detach / disconnect and danger zone', () => {
    it('detaches remote storage by clearing worker CEK, drafts, localStorage, and reloading', async () => {
      const mockReload = vi.fn();
      Object.defineProperty(window, 'location', {
        value: { reload: mockReload },
        writable: true,
        configurable: true,
      });
      harness.storageConfig = {
        type: 'remote',
        baseUrl: 'https://sync.example.com',
        password: '',
        userId: 'u1',
      };
      renderPage();

      await act(async () => {
        fireEvent.click(buttonByName(/Detach Remote Storage/));
      });

      expect(harness.clearAllDrafts).toHaveBeenCalledTimes(1);
      expect(harness.clearCek).toHaveBeenCalledTimes(1);
      expect(harness.clearCachedCEK).toHaveBeenCalledTimes(1);
      expect(harness.clearStorageConfig).toHaveBeenCalledTimes(1);
      expect(mockReload).toHaveBeenCalledTimes(1);
    });

    it('disconnects server backend without clearing worker CEK and stays enabled while loops run', async () => {
      const mockReload = vi.fn();
      Object.defineProperty(window, 'location', {
        value: { reload: mockReload },
        writable: true,
        configurable: true,
      });
      harness.storageConfig = { type: 'server', wsUrl: 'wss://gremlin.example.com' };
      harness.activeLoops = [{ loopId: 'loop_1' }];
      renderPage();

      const btn = buttonByName(/Disconnect Backend/);
      expect(btn).toBeEnabled();
      await act(async () => {
        fireEvent.click(btn);
      });

      expect(harness.clearCek).not.toHaveBeenCalled();
      expect(harness.clearCachedCEK).toHaveBeenCalledTimes(1);
      expect(harness.clearStorageConfig).toHaveBeenCalledTimes(1);
      expect(mockReload).toHaveBeenCalledTimes(1);
    });

    it('requires double confirmation to purge all data and respects cancellations', async () => {
      renderPage();
      expect(queryButtonByName(/Delete All Data/)).toBeNull();

      fireEvent.click(buttonByName(/Danger Zone/));
      const purgeButton = buttonByName(/Delete All Data/);

      // Cancel on first confirm
      harness.showDestructiveConfirm.mockResolvedValueOnce(false);
      await act(async () => {
        fireEvent.click(purgeButton);
      });
      expect(harness.showDestructiveConfirm).toHaveBeenCalledTimes(1);
      expect(harness.app.purgeAllData).not.toHaveBeenCalled();

      // Cancel on second confirm
      harness.showDestructiveConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await act(async () => {
        fireEvent.click(purgeButton);
      });
      expect(harness.showDestructiveConfirm).toHaveBeenCalledTimes(3);
      expect(harness.app.purgeAllData).not.toHaveBeenCalled();

      // Confirm both
      harness.showDestructiveConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      await act(async () => {
        fireEvent.click(purgeButton);
      });
      expect(harness.app.purgeAllData).toHaveBeenCalledTimes(1);
    });

    it('hides purge button in server mode and shows server reset instructions', () => {
      harness.storageConfig = { type: 'server', wsUrl: 'wss://gremlin.example.com' };
      renderPage();

      fireEvent.click(buttonByName(/Danger Zone/));
      expect(queryButtonByName(/Delete All Data/)).toBeNull();
      expect(screen.getByText(/Data deletion is not available in server mode/)).toBeInTheDocument();
    });
  });
});
