import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OOBEScreen } from '../OOBEScreen';

// Mock gremlinClient — OOBEScreen is now a thin shell over the protocol.
const mockInit = vi.fn().mockResolvedValue({
  ok: true,
  subscriberId: 'sub_test',
  serverVersion: '1.0.0-phase1',
});
const mockConfigureWorker = vi.fn().mockResolvedValue(undefined);
const mockValidateRemoteStorage = vi.fn().mockResolvedValue({ ok: true });
const mockIsStorageEmpty = vi.fn().mockResolvedValue(true);
const mockGetProjects = vi.fn().mockResolvedValue([]);
const mockGetAPIDefinitions = vi.fn().mockResolvedValue([]);
const mockClearCek = vi.fn().mockResolvedValue(undefined);
const mockImportFromBytes = vi.fn().mockResolvedValue({
  imported: 10,
  skipped: 2,
  errors: [],
});
const mockGenerateNewCEK = vi.fn().mockResolvedValue('generated_test_cek_base32');
const mockNormalizeCEK = vi.fn(async (input: string) => input);
const mockDeriveUserIdFromCEK = vi
  .fn()
  .mockResolvedValue('mock_user_id_64_chars_abcdef1234567890abcdef1234567890abcdef12');
const mockRebindGremlinTransport = vi.fn();
vi.mock('../../client', () => ({
  gremlinClient: {
    init: (...args: unknown[]) => mockInit(...args),
    configureWorker: (...args: unknown[]) => mockConfigureWorker(...args),
    validateRemoteStorage: (...args: unknown[]) => mockValidateRemoteStorage(...args),
    isStorageEmpty: () => mockIsStorageEmpty(),
    getProjects: () => mockGetProjects(),
    getAPIDefinitions: () => mockGetAPIDefinitions(),
    clearCek: () => mockClearCek(),
    importFromBytes: (...args: unknown[]) => mockImportFromBytes(...args),
    generateNewCEK: () => mockGenerateNewCEK(),
    normalizeCEK: (input: string) => mockNormalizeCEK(input),
    deriveUserIdFromCEK: (cek: string) => mockDeriveUserIdFromCEK(cek),
  },
  rebindGremlinTransport: (...args: unknown[]) => mockRebindGremlinTransport(...args),
}));

// Mock the WebSocket probe — jsdom has no real server to ping.
const mockProbeGremlinServer = vi.fn().mockResolvedValue({ ok: true });
vi.mock('../../lib/wsProbe', async () => {
  const actual = await vi.importActual<typeof import('../../lib/wsProbe')>('../../lib/wsProbe');
  return {
    normalizeWsUrl: actual.normalizeWsUrl,
    probeGremlinServer: (...args: unknown[]) => mockProbeGremlinServer(...args),
  };
});

// Mock the localStorage / hashing helpers so tests can assert against the
// values OOBEScreen would persist + send over the wire.
const mockSetCachedCEKString = vi.fn();
const mockClearCachedCEK = vi.fn();
const mockSetStorageConfig = vi.fn();
const mockHashPassword = vi.fn((password: string) =>
  Promise.resolve(password ? `hashed_${password}` : '')
);
const mockClearStorageConfig = vi.fn();
const mockGetStorageConfig = vi.fn().mockReturnValue({ type: 'local' });
const mockHasStorageConfig = vi.fn().mockReturnValue(false);
vi.mock('../../lib/localStorageBoot', () => ({
  setCachedCEKString: (cek: string) => mockSetCachedCEKString(cek),
  clearCachedCEK: () => mockClearCachedCEK(),
  setStorageConfig: (config: unknown) => mockSetStorageConfig(config),
  clearStorageConfig: () => mockClearStorageConfig(),
  getStorageConfig: () => mockGetStorageConfig(),
  hasStorageConfig: () => mockHasStorageConfig(),
  hashPassword: (password: string) => mockHashPassword(password),
}));

const mockShowDestructiveConfirm = vi.fn();
vi.mock('../../lib/alerts', () => ({
  showDestructiveConfirm: (...args: unknown[]) => mockShowDestructiveConfirm(...args),
}));

// Mock fetch for the /health probe in OOBEScreen's testRemoteConnection.
const mockFetch = vi.fn();

describe('OOBEScreen', () => {
  const mockOnComplete = vi.fn();

  const getFileInput = () => {
    return document.querySelector('input[type="file"]') as HTMLInputElement;
  };
  const radioByLabel = (pattern: RegExp) => {
    const label = Array.from(document.querySelectorAll<HTMLLabelElement>('label')).find(el =>
      pattern.test(el.textContent ?? '')
    );
    const input = label?.querySelector<HTMLInputElement>('input[type="radio"]');
    if (!input) throw new Error(`No radio matching ${String(pattern)}`);
    return input;
  };
  const getStartedBtn = () => screen.getByText(/Get Started/i).closest('button')!;

  function makeCsvFile(name = 'backup.csv', withArrayBuffer = false): File {
    const file = new File(['col1,col2\nval1,val2'], name, { type: 'text/csv' });
    Object.defineProperty(file, 'size', { value: 1024 });
    if (withArrayBuffer) {
      Object.defineProperty(file, 'arrayBuffer', {
        value: () => Promise.resolve(new ArrayBuffer(8)),
      });
    }
    return file;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    mockInit.mockResolvedValue({
      ok: true,
      subscriberId: 'sub_test',
      serverVersion: '1.0.0-phase1',
    });
    mockValidateRemoteStorage.mockResolvedValue({ ok: true });
    mockIsStorageEmpty.mockResolvedValue(true);
    mockGetProjects.mockResolvedValue([]);
    mockGetAPIDefinitions.mockResolvedValue([]);
    mockImportFromBytes.mockResolvedValue({ imported: 10, skipped: 2, errors: [] });
    mockProbeGremlinServer.mockResolvedValue({ ok: true });
    mockGetStorageConfig.mockReturnValue({ type: 'local' });
    mockHasStorageConfig.mockReturnValue(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('rendering', () => {
    it('renders welcome header, storage options, init options, enabled Get Started button, and local footer', () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);

      expect(screen.getByText('Welcome to GremlinOFA')).toBeInTheDocument();
      expect(screen.getByText("Let's get your workspace set up")).toBeInTheDocument();
      expect(screen.getByText('Storage System')).toBeInTheDocument();
      expect(screen.getByText('IndexedDB (Local)')).toBeInTheDocument();
      expect(screen.getByText('Data stored in your browser')).toBeInTheDocument();
      expect(screen.getByText('Remote Storage')).toBeInTheDocument();
      expect(screen.getByText('Sync across devices via storage-backend')).toBeInTheDocument();
      expect(screen.getByText('Remote Backend')).toBeInTheDocument();
      expect(screen.getByText('Full backend on a remote server (WebSocket)')).toBeInTheDocument();
      expect(screen.getByText('Initialize Data')).toBeInTheDocument();
      expect(screen.getByText('Start Fresh')).toBeInTheDocument();
      expect(screen.getByText('Import from Backup')).toBeInTheDocument();
      expect(radioByLabel(/Start Fresh/i)).toBeChecked();
      expect(getStartedBtn()).toBeEnabled();
      expect(
        screen.getByText('Your data is encrypted and stored locally in your browser')
      ).toBeInTheDocument();
    });
  });

  describe('init mode, file input, CEK input, and import validation', () => {
    it('toggles import fields when switching between Import from Backup and Start Fresh', () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);

      const importRadio = radioByLabel(/Import from Backup/i);
      fireEvent.click(importRadio);
      expect(importRadio).toBeChecked();
      expect(screen.getByText('Backup File (CSV)')).toBeInTheDocument();
      expect(screen.getByText('Encryption Key')).toBeInTheDocument();
      expect(getFileInput()).toHaveAttribute('accept', '.csv');

      const freshRadio = radioByLabel(/Start Fresh/i);
      fireEvent.click(freshRadio);
      expect(freshRadio).toBeChecked();
      expect(screen.queryByText('Backup File (CSV)')).not.toBeInTheDocument();
    });

    it('rejects non-CSV files and accepts valid CSV files', () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);
      fireEvent.click(radioByLabel(/Import from Backup/i));

      const fileInput = getFileInput();
      const invalidFile = new File(['content'], 'test.txt', { type: 'text/plain' });
      fireEvent.change(fileInput, { target: { files: [invalidFile] } });
      expect(screen.getByText('Please select a CSV file')).toBeInTheDocument();

      fireEvent.change(fileInput, { target: { files: [makeCsvFile()] } });
      expect(screen.queryByText('Please select a CSV file')).not.toBeInTheDocument();
      expect(screen.getByText(/Selected: backup.csv/)).toBeInTheDocument();
    });

    it('enables Get Started in import mode only when both file and CEK are provided', () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);
      fireEvent.click(radioByLabel(/Import from Backup/i));

      const getStartedButton = getStartedBtn();
      const cekInput = screen.getByPlaceholderText('Enter the encryption key from your backup...');

      // Neither file nor CEK
      expect(getStartedButton).toBeDisabled();

      // CEK only (no file)
      fireEvent.change(cekInput, { target: { value: 'test-cek' } });
      expect(cekInput).toHaveValue('test-cek');
      expect(getStartedButton).toBeDisabled();

      // File only (clear CEK)
      fireEvent.change(cekInput, { target: { value: '' } });
      fireEvent.change(getFileInput(), { target: { files: [makeCsvFile()] } });
      expect(getStartedButton).toBeDisabled();

      // Both file and CEK
      fireEvent.change(cekInput, { target: { value: 'test-cek' } });
      expect(getStartedButton).toBeEnabled();
    });
  });

  describe('fresh mode flow', () => {
    it('persists CEK + local storage config, inits the worker, and calls onComplete', async () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);

      await act(async () => {
        fireEvent.click(getStartedBtn());
      });

      expect(mockSetCachedCEKString).toHaveBeenCalledWith('generated_test_cek_base32');
      expect(mockSetStorageConfig).toHaveBeenCalledWith({ type: 'local' });
      // Storage config flows through `configureWorker` (out-of-band),
      // not the typed `init` envelope. `init` only carries `{cek}`.
      expect(mockConfigureWorker).toHaveBeenCalledWith({ type: 'local' });
      expect(mockInit).toHaveBeenCalledWith({
        cek: 'generated_test_cek_base32',
      });
      expect(mockOnComplete).toHaveBeenCalledWith({
        mode: 'fresh',
        cek: 'generated_test_cek_base32',
        storageType: 'indexeddb',
      });
    });
  });

  describe('import mode flow', () => {
    async function startRestore() {
      render(<OOBEScreen onComplete={mockOnComplete} />);
      fireEvent.click(radioByLabel(/Import from Backup/i));
      fireEvent.change(getFileInput(), { target: { files: [makeCsvFile('backup.csv', true)] } });
      fireEvent.change(
        screen.getByPlaceholderText('Enter the encryption key from your backup...'),
        { target: { value: 'testcekbase32' } }
      );
      await act(async () => {
        fireEvent.click(getStartedBtn());
      });
    }

    it('streams the backup through importFromBytes in replace mode without asking on empty storage and calls onComplete', async () => {
      mockImportFromBytes.mockResolvedValue({
        imported: 15,
        skipped: 3,
        errors: [],
      });

      await startRestore();

      expect(mockShowDestructiveConfirm).not.toHaveBeenCalled();
      expect(mockImportFromBytes).toHaveBeenCalledTimes(1);
      const [bytes, sourceCek, mode] = mockImportFromBytes.mock.calls[0];
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(sourceCek).toBe('testcekbase32');
      expect(mode).toBe('replace');
      expect(mockOnComplete).toHaveBeenCalledWith({
        mode: 'import',
        cek: 'testcekbase32',
        storageType: 'indexeddb',
        importStats: {
          imported: 15,
          skipped: 3,
          errors: [],
        },
      });
    });

    it('asks twice before restoring over existing data', async () => {
      mockIsStorageEmpty.mockResolvedValue(false);
      mockShowDestructiveConfirm.mockResolvedValue(true);

      await startRestore();

      expect(mockImportFromBytes).toHaveBeenCalled();
      expect(mockShowDestructiveConfirm).toHaveBeenCalledTimes(2);
    });

    it('leaves nothing configured when the restore over existing data is cancelled', async () => {
      mockIsStorageEmpty.mockResolvedValue(false);
      mockShowDestructiveConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      await startRestore();

      expect(mockShowDestructiveConfirm).toHaveBeenCalledTimes(2);
      expect(getStartedBtn()).toBeEnabled();
      expect(mockImportFromBytes).not.toHaveBeenCalled();
      expect(mockSetCachedCEKString).not.toHaveBeenCalled();
      expect(mockClearStorageConfig).toHaveBeenCalled();
      expect(mockClearCek).not.toHaveBeenCalled();
      expect(mockOnComplete).not.toHaveBeenCalled();
      expect(screen.queryByText(/error/i)).not.toBeInTheDocument();
    });
  });

  describe('remote storage selection', () => {
    it('shows remote options and footer when selected, and hides them when switching back to IndexedDB', () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);

      const remoteRadio = radioByLabel(/Remote Storage/i);
      fireEvent.click(remoteRadio);

      expect(remoteRadio).toBeChecked();
      expect(screen.getByText('Server URL')).toBeInTheDocument();
      expect(
        screen.getByPlaceholderText('https://example.com/storage or /storage')
      ).toBeInTheDocument();
      expect(
        screen.getByText('Your data is encrypted before being sent to the server')
      ).toBeInTheDocument();

      fireEvent.click(radioByLabel(/IndexedDB/i));
      expect(screen.queryByText('Server URL')).not.toBeInTheDocument();
    });

    it('persists remote storage config with hashed password and derived userId', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ status: 'ok' }),
      });

      render(<OOBEScreen onComplete={mockOnComplete} />);
      fireEvent.click(radioByLabel(/Remote Storage/i));
      fireEvent.change(screen.getByPlaceholderText('https://example.com/storage or /storage'), {
        target: { value: 'https://my-server.com/storage' },
      });
      fireEvent.change(screen.getByPlaceholderText('Server password if configured'), {
        target: { value: 'secret123' },
      });

      await act(async () => {
        fireEvent.click(getStartedBtn());
      });

      expect(mockSetStorageConfig).toHaveBeenCalledWith({
        type: 'remote',
        baseUrl: 'https://my-server.com/storage',
        password: 'hashed_secret123',
        userId: 'mock_user_id_64_chars_abcdef1234567890abcdef1234567890abcdef12',
      });
    });

    it('shows error when remote connection probe fails', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ error: 'Connection refused' }),
      });

      render(<OOBEScreen onComplete={mockOnComplete} />);
      fireEvent.click(radioByLabel(/Remote Storage/i));
      fireEvent.change(screen.getByPlaceholderText('https://example.com/storage or /storage'), {
        target: { value: 'https://my-server.com/storage' },
      });

      await act(async () => {
        fireEvent.click(getStartedBtn());
      });

      expect(
        screen.getByText('Could not connect to storage backend. Please verify the URL.')
      ).toBeInTheDocument();
    });
  });

  describe('server (WebSocket) storage selection', () => {
    it('shows server options, validates wsUrl, updates footer, and resets Use Existing Data on IndexedDB switch', () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);

      fireEvent.click(radioByLabel(/Remote Backend/i));

      expect(screen.getByText('WebSocket URL')).toBeInTheDocument();
      const urlInput = screen.getByPlaceholderText(
        'ws://localhost:3100 or wss://gremlin.example.com'
      );
      expect(urlInput).toBeInTheDocument();
      expect(screen.getByText('Use Existing Data')).toBeInTheDocument();
      expect(
        screen.getAllByText(
          'The server owns storage and runs the backend — your browser handles the UI'
        ).length
      ).toBeGreaterThanOrEqual(1);
      expect(getStartedBtn()).toBeDisabled();

      fireEvent.change(urlInput, { target: { value: 'ws://localhost:3100' } });
      expect(getStartedBtn()).toBeEnabled();

      fireEvent.click(radioByLabel(/Use Existing Data/i));
      fireEvent.click(radioByLabel(/IndexedDB/i));
      expect(screen.queryByText('Use Existing Data')).not.toBeInTheDocument();
      expect(radioByLabel(/Start Fresh/i)).toBeChecked();
    });

    it('persists server config and skips configureWorker in fresh mode', async () => {
      render(<OOBEScreen onComplete={mockOnComplete} />);

      fireEvent.click(radioByLabel(/Remote Backend/i));
      fireEvent.change(
        screen.getByPlaceholderText('ws://localhost:3100 or wss://gremlin.example.com'),
        { target: { value: 'ws://localhost:3100' } }
      );

      await act(async () => {
        fireEvent.click(getStartedBtn());
      });

      expect(mockSetStorageConfig).toHaveBeenCalledWith({
        type: 'server',
        wsUrl: 'ws://localhost:3100/',
      });
      expect(mockRebindGremlinTransport).toHaveBeenCalledWith({
        type: 'server',
        wsUrl: 'ws://localhost:3100/',
      });
      expect(mockConfigureWorker).not.toHaveBeenCalled();
      expect(mockInit).toHaveBeenCalledWith({ cek: 'generated_test_cek_base32' });
      expect(mockOnComplete).toHaveBeenCalledWith({
        mode: 'fresh',
        cek: 'generated_test_cek_base32',
        storageType: 'server',
      });
    });
  });
});
