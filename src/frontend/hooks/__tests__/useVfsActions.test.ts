import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useVfsActions } from '../useVfsActions';
import type { VfsAdapter } from '../../../shared/protocol/types/vfs';
import type { VfsTreeState } from '../useVfsTree';

const alerts = vi.hoisted(() => ({
  showAlert: vi.fn(),
  showDestructiveConfirm: vi.fn(),
  showPrompt: vi.fn(),
}));
vi.mock('../useAlert', () => ({ useAlert: () => alerts }));

const downloadBlob = vi.hoisted(() => vi.fn());
vi.mock('../../lib/download', () => ({ downloadBlob }));

const archive = vi.hoisted(() => ({
  collectFolderFiles: vi.fn(),
  importZip: vi.fn(),
  planZipImport: vi.fn(),
  toFileContent: vi.fn((bytes: Uint8Array) => new TextDecoder().decode(bytes)),
  unzipArchive: vi.fn(),
  zipFiles: vi.fn(),
}));
vi.mock('../../lib/vfsArchive', () => archive);

function makeFile(name: string, content = 'hello'): File {
  const file = new File([content], name, { type: 'text/plain' });
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new TextEncoder().encode(content).buffer,
  });
  return file;
}

describe('useVfsActions', () => {
  let adapter: {
    createFile: ReturnType<typeof vi.fn>;
    mkdir: ReturnType<typeof vi.fn>;
    writeFile: ReturnType<typeof vi.fn>;
    deleteFile: ReturnType<typeof vi.fn>;
    rmdir: ReturnType<typeof vi.fn>;
  };
  let tree: {
    refresh: ReturnType<typeof vi.fn>;
    expand: ReturnType<typeof vi.fn>;
  };
  let onCreated: ReturnType<typeof vi.fn>;
  let onDeleted: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = {
      createFile: vi.fn().mockResolvedValue(undefined),
      mkdir: vi.fn().mockResolvedValue(undefined),
      writeFile: vi.fn().mockResolvedValue(undefined),
      deleteFile: vi.fn().mockResolvedValue(undefined),
      rmdir: vi.fn().mockResolvedValue(undefined),
    };
    tree = {
      refresh: vi.fn(),
      expand: vi.fn(),
    };
    onCreated = vi.fn();
    onDeleted = vi.fn();
    alerts.showAlert.mockResolvedValue(undefined);
    alerts.showDestructiveConfirm.mockResolvedValue(true);
    alerts.showPrompt.mockResolvedValue(null);
  });

  function mountActions() {
    return renderHook(() =>
      useVfsActions({
        adapter: adapter as unknown as VfsAdapter,
        tree: tree as unknown as VfsTreeState,
        onCreated: onCreated as unknown as (
          path: string,
          type: 'file' | 'dir',
          isNew: boolean
        ) => void,
        onDeleted: onDeleted as unknown as (path: string) => void,
      })
    );
  }

  describe('createFile and createFolder', () => {
    it('does nothing when prompt is cancelled', async () => {
      const { result } = mountActions();
      alerts.showPrompt.mockResolvedValue(null);

      await act(async () => {
        await result.current.createFile('/docs');
        await result.current.createFolder('/docs');
      });

      expect(adapter.createFile).not.toHaveBeenCalled();
      expect(adapter.mkdir).not.toHaveBeenCalled();
    });

    it('creates file and folder, refreshes tree, and calls onCreated', async () => {
      const { result } = mountActions();
      alerts.showPrompt.mockResolvedValueOnce('note.md').mockResolvedValueOnce('sub');

      await act(async () => {
        await result.current.createFile('/docs');
      });
      expect(adapter.createFile).toHaveBeenCalledWith('/docs/note.md', '');
      expect(tree.refresh).toHaveBeenCalledWith('/docs');
      expect(onCreated).toHaveBeenCalledWith('/docs/note.md', 'file', true);

      await act(async () => {
        await result.current.createFolder('/docs');
      });
      expect(adapter.mkdir).toHaveBeenCalledWith('/docs/sub');
      expect(onCreated).toHaveBeenCalledWith('/docs/sub', 'dir', true);
    });

    it('alerts on createFile / createFolder errors without calling onCreated', async () => {
      const { result } = mountActions();
      alerts.showPrompt.mockResolvedValueOnce('dup.md').mockResolvedValueOnce('bad');
      adapter.createFile.mockRejectedValueOnce(new Error('ALREADY_EXISTS'));
      adapter.mkdir.mockRejectedValueOnce(new Error('READONLY'));

      await act(async () => {
        await result.current.createFile('/');
      });
      expect(alerts.showAlert).toHaveBeenCalledWith('Couldn’t create file', 'ALREADY_EXISTS');

      await act(async () => {
        await result.current.createFolder('/');
      });
      expect(alerts.showAlert).toHaveBeenCalledWith('Couldn’t create folder', 'READONLY');
      expect(onCreated).not.toHaveBeenCalled();
    });
  });

  describe('uploadFiles', () => {
    it('uploads a single file and calls onCreated with isNew=false', async () => {
      const { result } = mountActions();

      await act(async () => {
        await result.current.uploadFiles('/docs', [makeFile('a.txt', 'abc')]);
      });

      expect(adapter.writeFile).toHaveBeenCalledWith('/docs/a.txt', 'abc');
      expect(tree.refresh).toHaveBeenCalledWith('/docs');
      expect(onCreated).toHaveBeenCalledWith('/docs/a.txt', 'file', false);
      expect(alerts.showAlert).not.toHaveBeenCalled();
    });

    it('summarizes multi-file failures and truncates beyond 8 entries', async () => {
      const { result } = mountActions();
      adapter.writeFile.mockImplementation(async (path: string) => {
        if (!path.endsWith('ok.txt')) throw new Error('disk full');
      });
      const files = [
        makeFile('ok.txt'),
        ...Array.from({ length: 10 }, (_, i) => makeFile(`f${i}.txt`)),
      ];

      await act(async () => {
        await result.current.uploadFiles('/', files);
      });

      expect(onCreated).not.toHaveBeenCalled();
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Some files weren’t uploaded',
        expect.stringMatching(/Uploaded 1 of 11[\s\S]*• \/f0\.txt: disk full[\s\S]*…and 2 more/)
      );
    });
  });

  describe('uploadZip', () => {
    it('alerts when the zip archive cannot be read', async () => {
      const { result } = mountActions();
      archive.unzipArchive.mockRejectedValueOnce(new Error('corrupt zip'));

      await act(async () => {
        await result.current.uploadZip('/', makeFile('bad.zip'));
      });

      expect(alerts.showAlert).toHaveBeenCalledWith('Couldn’t read the ZIP', 'corrupt zip');
    });

    it('alerts when the zip has no extractable files and notes skipped paths', async () => {
      const { result } = mountActions();
      archive.unzipArchive.mockResolvedValueOnce({});
      archive.planZipImport.mockReturnValueOnce({
        files: [],
        emptyDirs: [],
        skipped: ['../escape.txt'],
      });

      await act(async () => {
        await result.current.uploadZip('/docs', makeFile('empty.zip'));
      });

      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Nothing to extract',
        expect.stringContaining('Skipped 1 entries pointing outside the folder: ../escape.txt')
      );
    });

    it('extracts files, refreshes and expands dir, and reports partial failures', async () => {
      const { result } = mountActions();
      const plan = {
        files: [{ path: 'a.txt', data: new Uint8Array([1]) }],
        emptyDirs: [],
        skipped: ['../bad'],
      };
      archive.unzipArchive.mockResolvedValueOnce({ 'a.txt': new Uint8Array([1]) });
      archive.planZipImport.mockReturnValueOnce(plan);
      archive.importZip.mockResolvedValueOnce({
        written: 0,
        failed: [{ path: '/docs/a.txt', message: 'fail' }],
      });

      await act(async () => {
        await result.current.uploadZip('/docs', makeFile('bundle.zip'));
      });

      expect(tree.refresh).toHaveBeenCalledWith('/docs');
      expect(tree.expand).toHaveBeenCalledWith('/docs');
      expect(alerts.showAlert).toHaveBeenCalledWith(
        'ZIP partly extracted',
        expect.stringMatching(/Extracted 0 of 1 files[\s\S]*• \/docs\/a\.txt: fail[\s\S]*\.\.\/bad/)
      );
    });
  });

  describe('downloadZip', () => {
    it('alerts when folder is empty', async () => {
      const { result } = mountActions();
      archive.collectFolderFiles.mockResolvedValueOnce({});

      await act(async () => {
        await result.current.downloadZip('/docs');
      });

      expect(alerts.showAlert).toHaveBeenCalledWith(
        'Nothing to download',
        'This folder has no files.'
      );
      expect(downloadBlob).not.toHaveBeenCalled();
    });

    it('zips root as memory-files.zip and subfolders as <name>.zip', async () => {
      const { result } = mountActions();
      archive.collectFolderFiles.mockResolvedValue({ 'a.txt': new Uint8Array([65]) });
      archive.zipFiles.mockResolvedValue(new Uint8Array([80, 75]));

      await act(async () => {
        await result.current.downloadZip('/');
      });
      expect(downloadBlob).toHaveBeenLastCalledWith(expect.any(Blob), 'memory-files.zip');

      await act(async () => {
        await result.current.downloadZip('/docs/notes');
      });
      expect(downloadBlob).toHaveBeenLastCalledWith(expect.any(Blob), 'notes.zip');
    });

    it('alerts when zip building fails', async () => {
      const { result } = mountActions();
      archive.collectFolderFiles.mockRejectedValueOnce(new Error('IO error'));

      await act(async () => {
        await result.current.downloadZip('/');
      });

      expect(alerts.showAlert).toHaveBeenCalledWith('Couldn’t build the ZIP', 'IO error');
    });
  });

  describe('deleteEntry and busy guard', () => {
    it('deletes files and folders after confirmation and aborts when cancelled', async () => {
      const { result } = mountActions();

      alerts.showDestructiveConfirm.mockResolvedValueOnce(false);
      await act(async () => {
        await result.current.deleteEntry('/docs/a.md', 'file');
      });
      expect(adapter.deleteFile).not.toHaveBeenCalled();

      alerts.showDestructiveConfirm.mockResolvedValueOnce(true);
      await act(async () => {
        await result.current.deleteEntry('/docs/a.md', 'file');
      });
      expect(adapter.deleteFile).toHaveBeenCalledWith('/docs/a.md');
      expect(tree.refresh).toHaveBeenCalledWith('/docs');
      expect(onDeleted).toHaveBeenCalledWith('/docs/a.md');

      alerts.showDestructiveConfirm.mockResolvedValueOnce(true);
      await act(async () => {
        await result.current.deleteEntry('/docs/sub', 'dir');
      });
      expect(adapter.rmdir).toHaveBeenCalledWith('/docs/sub', true);
      expect(onDeleted).toHaveBeenCalledWith('/docs/sub');
    });

    it('alerts on delete error without calling onDeleted', async () => {
      const { result } = mountActions();
      adapter.rmdir.mockRejectedValueOnce(new Error('LOCKED'));

      await act(async () => {
        await result.current.deleteEntry('/docs', 'dir');
      });

      expect(alerts.showAlert).toHaveBeenCalledWith('Couldn’t delete folder', 'LOCKED');
      expect(onDeleted).not.toHaveBeenCalled();
    });

    it('ignores concurrent actions while busy and resets busy after completion', async () => {
      let finishWrite!: () => void;
      adapter.writeFile.mockReturnValueOnce(
        new Promise<void>(resolve => {
          finishWrite = resolve;
        })
      );
      const { result } = mountActions();

      let firstUpload!: Promise<void>;
      await act(async () => {
        firstUpload = result.current.uploadFiles('/', [makeFile('first.txt')]);
      });
      expect(result.current.busy).toEqual({ label: 'Uploading' });

      // Second action while busy is ignored
      await act(async () => {
        await result.current.uploadFiles('/', [makeFile('second.txt')]);
      });
      expect(adapter.writeFile).toHaveBeenCalledTimes(1);

      await act(async () => {
        finishWrite();
        await firstUpload;
      });
      expect(result.current.busy).toBeNull();
    });
  });
});
