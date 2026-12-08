import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router-dom';
import VfsManagerView from '../VfsManagerView';
import { normalizePath } from '../../../lib/vfsPath';
import type { DirEntry } from '../../../../shared/protocol/types/vfs';

const entry = (name: string, type: 'file' | 'dir', size?: number): DirEntry => ({
  name,
  type,
  deleted: false,
  createdAt: 0,
  updatedAt: 1_700_000_000_000,
  size,
});

let listings: Record<string, DirEntry[]>;
let contents: Record<string, string>;

const mockAdapter = vi.hoisted(() => ({
  readDir: vi.fn(),
  readFileWithMeta: vi.fn(),
  getFileMeta: vi.fn(),
  createFile: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  deleteFile: vi.fn(),
  rmdir: vi.fn(),
}));

vi.mock('../../../client', () => ({
  gremlinClient: { getVfsAdapter: vi.fn(() => mockAdapter) },
}));

let mockIsMobile = false;
vi.mock('../../../hooks/useIsMobile', () => ({ useIsMobile: () => mockIsMobile }));

const alerts = vi.hoisted(() => ({
  showAlert: vi.fn(),
  showConfirm: vi.fn(),
  showDestructiveConfirm: vi.fn(),
  showPrompt: vi.fn(),
}));
vi.mock('../../../hooks/useAlert', () => ({ useAlert: () => alerts }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function Location() {
  return <div data-testid="location">{useLocation().pathname}</div>;
}

/** Mirrors App's route: the splat is the selection, keyed by project only */
function Route_() {
  const { projectId, '*': splat } = useParams();
  return (
    <VfsManagerView key={projectId} projectId={projectId!} path={normalizePath(splat ?? '')} />
  );
}

async function renderAt(url: string) {
  const view = render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/project/:projectId/vfs/*" element={<Route_ />} />
        <Route path="*" element={null} />
      </Routes>
      <Location />
    </MemoryRouter>
  );
  await act(async () => {});
  return view;
}

const location = () => screen.getByTestId('location').textContent;
const treeRow = (name: string) => {
  const tree = document.querySelector<HTMLElement>('[role="tree"]')!;
  const pattern = new RegExp(name);
  const found = Array.from(tree.querySelectorAll<HTMLElement>('[role="treeitem"]')).find(el =>
    pattern.test(el.textContent ?? '')
  );
  if (!found) throw new Error(`No treeitem matching /${name}/`);
  return found;
};
const folderListing = () => document.querySelector<HTMLElement>('ul[aria-label="Folder contents"]');
const queryDialog = (name?: string) =>
  document.querySelector<HTMLElement>(
    name ? `[role="dialog"][aria-label="${name}"]` : '[role="dialog"]'
  );
const findLink = (name: string, root: ParentNode = document) => {
  const found = Array.from(root.querySelectorAll<HTMLAnchorElement>('a')).find(
    a => a.textContent === name
  );
  if (!found) throw new Error(`No link named "${name}"`);
  return found;
};

beforeEach(() => {
  vi.clearAllMocks();
  mockIsMobile = false;
  listings = {
    '/': [entry('docs', 'dir'), entry('notes.md', 'file', 12), entry('my notes #1.md', 'file', 3)],
    '/docs': [entry('guide.md', 'file', 5)],
  };
  contents = {
    '/notes.md': 'Note content',
    '/my notes #1.md': 'odd name',
    '/docs/guide.md': 'Guide content',
  };
  mockAdapter.readDir.mockImplementation(async (path: string) => {
    if (!listings[path]) throw new Error(`Path not found: ${path}`);
    return listings[path];
  });
  mockAdapter.readFileWithMeta.mockImplementation(async (path: string) => {
    if (!(path in contents)) throw new Error(`Path not found: ${path}`);
    return { content: contents[path], isBinary: false, mime: 'text/plain' };
  });
  mockAdapter.getFileMeta.mockResolvedValue({
    version: 3,
    createdAt: 0,
    updatedAt: 0,
    minStoredVersion: 1,
    storedVersionCount: 3,
  });
  for (const fn of [
    mockAdapter.createFile,
    mockAdapter.mkdir,
    mockAdapter.writeFile,
    mockAdapter.deleteFile,
    mockAdapter.rmdir,
  ]) {
    fn.mockResolvedValue(undefined);
  }
});

describe('VfsManagerView', () => {
  describe('URL follows the selection', () => {
    it('opens on the root folder and lists its contents, folders first', async () => {
      await renderAt('/project/p1/vfs');
      expect(screen.getByText('Memory Files', { selector: 'h1,h2,h3' })).toBeInTheDocument();
      const listing = folderListing()!;
      expect(listing).toBeInTheDocument();
      expect(Array.from(listing.querySelectorAll('button')).map(b => b.textContent)).toEqual([
        expect.stringContaining('docs'),
        expect.stringContaining('my notes #1.md'),
        expect.stringContaining('notes.md'),
      ]);
    });

    it('rewrites the URL when a file is picked in the tree', async () => {
      await renderAt('/project/p1/vfs');
      await act(async () => {
        fireEvent.click(treeRow('notes\\.md'));
      });

      expect(location()).toBe('/project/p1/vfs/notes.md');
      expect(screen.getByText('Note content')).toBeInTheDocument();
    });

    it('round-trips names with spaces, # and % through the URL', async () => {
      await renderAt('/project/p1/vfs');
      await act(async () => {
        fireEvent.click(treeRow('my notes #1'));
      });

      expect(location()).toBe('/project/p1/vfs/my%20notes%20%231.md');
      expect(screen.getByText('odd name')).toBeInTheDocument();
      expect(treeRow('my notes #1')).toHaveAttribute('aria-selected', 'true');
    });

    it('opens a folder from the contents list and reveals it in the tree', async () => {
      await renderAt('/project/p1/vfs');
      const listing = folderListing()!;
      await act(async () => {
        fireEvent.click(within(listing).getByText('docs').closest('button')!);
      });

      expect(location()).toBe('/project/p1/vfs/docs');
      expect(treeRow('guide\\.md')).toBeInTheDocument();
      expect(treeRow('docs')).toHaveAttribute('aria-selected', 'true');
    });
  });

  describe('deep links', () => {
    it('opens a nested file with its folders expanded', async () => {
      await renderAt('/project/p1/vfs/docs/guide.md');
      expect(screen.getByText('Guide content')).toBeInTheDocument();
      expect(treeRow('guide\\.md')).toHaveAttribute('aria-selected', 'true');
    });

    it('reads a trailing slash as the folder itself', async () => {
      await renderAt('/project/p1/vfs/docs/');
      expect(folderListing()).toBeInTheDocument();
      expect(treeRow('docs')).toHaveAttribute('aria-selected', 'true');
    });

    it('opens a folder', async () => {
      await renderAt('/project/p1/vfs/docs');
      const listing = folderListing()!;
      expect(listing).toBeInTheDocument();
      expect(within(listing).getByText('guide.md').closest('button')).toBeInTheDocument();
    });

    it('explains a path that does not exist and offers its parent', async () => {
      await renderAt('/project/p1/vfs/docs/gone.md');
      expect(screen.getByText(/It may have been deleted or moved/)).toBeInTheDocument();
      expect(screen.getByText('/docs/gone.md')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByText('Open parent folder'));
      });
      expect(location()).toBe('/project/p1/vfs/docs');
    });

    it('keeps the user’s pick when the deep link’s folder finishes loading later', async () => {
      const slowListing = deferred<DirEntry[]>();
      mockAdapter.readDir.mockImplementation(async (path: string) =>
        path === '/slow' ? slowListing.promise : listings[path]
      );

      await renderAt('/project/p1/vfs/slow/file.md');
      await act(async () => {
        fireEvent.click(treeRow('notes\\.md'));
      });
      await act(async () => slowListing.resolve([entry('file.md', 'file')]));

      expect(location()).toBe('/project/p1/vfs/notes.md');
      expect(screen.getByText('Note content')).toBeInTheDocument();
    });
  });

  describe('links in rendered Markdown', () => {
    const openLinkFrom = async (markdown: string, name: string) => {
      contents['/notes.md'] = markdown;
      await renderAt('/project/p1/vfs/notes.md');
      await act(async () => {
        fireEvent.click(findLink(name));
      });
    };

    it('open a file in a folder the tree hasn’t loaded yet', async () => {
      await openLinkFrom('[guide](docs/guide.md)', 'guide');
      expect(screen.getByText('Guide content')).toBeInTheDocument();
      expect(location()).toBe('/project/p1/vfs/docs/guide.md');
      expect(treeRow('guide\\.md')).toHaveAttribute('aria-selected', 'true');
    });

    it('open a folder', async () => {
      await openLinkFrom('[docs](./docs)', 'docs');
      expect(folderListing()).toBeInTheDocument();
      expect(location()).toBe('/project/p1/vfs/docs');
    });

    it('explain a link to nothing', async () => {
      await openLinkFrom('[old](archive/old.md)', 'old');
      expect(screen.getByText(/It may have been deleted or moved/)).toBeInTheDocument();
      expect(location()).toBe('/project/p1/vfs/archive/old.md');
    });
  });

  describe('mobile', () => {
    beforeEach(() => {
      mockIsMobile = true;
    });

    it('opens a tapped file in a sheet and keeps the selection when it closes', async () => {
      await renderAt('/project/p1/vfs');
      await act(async () => {
        fireEvent.click(treeRow('notes\\.md'));
      });

      const sheet = queryDialog('notes.md')!;
      expect(sheet).toBeInTheDocument();
      expect(within(sheet).getByText('Note content')).toBeInTheDocument();
      fireEvent.click(within(sheet).getByLabelText('Close'));

      expect(queryDialog()).not.toBeInTheDocument();
      expect(location()).toBe('/project/p1/vfs/notes.md');
      expect(treeRow('notes\\.md')).toHaveAttribute('aria-selected', 'true');
    });

    it('opens a deep-linked file in the sheet', async () => {
      await renderAt('/project/p1/vfs/notes.md');
      expect(queryDialog('notes.md')).toBeInTheDocument();
    });

    it('does not open the sheet when the viewport later crosses into mobile', async () => {
      mockIsMobile = false;
      const view = await renderAt('/project/p1/vfs/notes.md');
      expect(screen.getByText('Note content')).toBeInTheDocument();

      mockIsMobile = true;
      await act(async () => {
        view.rerender(
          <MemoryRouter initialEntries={['/project/p1/vfs/notes.md']}>
            <Routes>
              <Route path="/project/:projectId/vfs/*" element={<Route_ />} />
            </Routes>
            <Location />
          </MemoryRouter>
        );
      });
      expect(treeRow('notes\\.md')).toBeInTheDocument();
      expect(queryDialog()).not.toBeInTheDocument();
    });

    it('follows a rendered link to a file in the sheet', async () => {
      contents['/notes.md'] = '[guide](docs/guide.md)';
      await renderAt('/project/p1/vfs/notes.md');
      const sheet = queryDialog('notes.md')!;
      expect(sheet).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(findLink('guide', sheet));
      });

      const next = queryDialog('guide.md')!;
      expect(next).toBeInTheDocument();
      expect(within(next).getByText('Guide content')).toBeInTheDocument();
    });

    it('offers the folder actions for the selected file’s folder', async () => {
      await renderAt('/project/p1/vfs/docs/guide.md');
      expect(queryDialog()).toBeInTheDocument();
      expect(screen.getByText(/^In/)).toHaveTextContent('In /docs');
    });
  });

  describe('actions', () => {
    it('creates a file in the selected folder, then shows it in the editor', async () => {
      alerts.showPrompt.mockResolvedValue('new.md');
      contents['/docs/new.md'] = '';
      await renderAt('/project/p1/vfs/docs');
      expect(folderListing()).toBeInTheDocument();

      listings['/docs'] = [...listings['/docs'], entry('new.md', 'file')];
      await act(async () => {
        fireEvent.click(screen.getByText('New file'));
      });

      expect(mockAdapter.createFile).toHaveBeenCalledWith('/docs/new.md', '');
      expect(alerts.showPrompt).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'New file', message: 'In /docs' })
      );
      expect(location()).toBe('/project/p1/vfs/docs/new.md');
      expect(screen.getByLabelText('File content')).toBeInTheDocument();
      expect(treeRow('new\\.md')).toHaveAttribute('aria-selected', 'true');
    });

    it('does nothing when the name prompt is cancelled', async () => {
      alerts.showPrompt.mockResolvedValue(null);
      await renderAt('/project/p1/vfs');
      expect(folderListing()).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByText('New folder'));
      });
      expect(alerts.showPrompt).toHaveBeenCalled();
      expect(mockAdapter.mkdir).not.toHaveBeenCalled();
    });

    it('selects the parent after deleting the open file', async () => {
      alerts.showDestructiveConfirm.mockResolvedValue(true);
      await renderAt('/project/p1/vfs/docs/guide.md');
      expect(screen.getByText('Guide content')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByLabelText('Delete file'));
      });
      expect(mockAdapter.deleteFile).toHaveBeenCalledWith('/docs/guide.md');
      expect(location()).toBe('/project/p1/vfs/docs');
    });

    it('selects the parent after deleting a folder that holds the selection', async () => {
      alerts.showDestructiveConfirm.mockResolvedValue(true);
      await renderAt('/project/p1/vfs/docs');
      expect(folderListing()).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByText('Delete'));
      });
      expect(mockAdapter.rmdir).toHaveBeenCalledWith('/docs', true);
      expect(location()).toBe('/project/p1/vfs');
    });

    it('has no Delete for the root folder', async () => {
      await renderAt('/project/p1/vfs');
      expect(folderListing()).toBeInTheDocument();
      expect(screen.queryByText('Delete')).not.toBeInTheDocument();
    });

    it('reports a failed delete in a dialog', async () => {
      alerts.showDestructiveConfirm.mockResolvedValue(true);
      mockAdapter.deleteFile.mockRejectedValue(new Error('READONLY'));
      await renderAt('/project/p1/vfs/notes.md');
      expect(screen.getByText('Note content')).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByLabelText('Delete file'));
      });
      expect(alerts.showAlert).toHaveBeenCalledWith('Couldn’t delete file', 'READONLY');
      expect(location()).toBe('/project/p1/vfs/notes.md');
    });

    it('shows upload progress in the status strip and disables the actions meanwhile', async () => {
      const write = deferred<void>();
      mockAdapter.writeFile.mockReturnValueOnce(write.promise);
      await renderAt('/project/p1/vfs');
      expect(folderListing()).toBeInTheDocument();

      const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
      // jsdom's File has no arrayBuffer()
      Object.defineProperty(file, 'arrayBuffer', {
        value: async () => new TextEncoder().encode('hello').buffer,
      });
      await act(async () => {
        fireEvent.change(screen.getByTestId('vfs-upload-input'), { target: { files: [file] } });
      });

      expect(screen.getByText(/Uploading/)).toBeInTheDocument();
      expect(screen.getByText('New file')).toBeDisabled();

      contents['/hello.txt'] = 'hello';
      await act(async () => {
        write.resolve();
      });
      expect(screen.queryByText(/Uploading/)).not.toBeInTheDocument();
      expect(mockAdapter.writeFile).toHaveBeenCalledWith('/hello.txt', 'hello');
      expect(location()).toBe('/project/p1/vfs/hello.txt');
    });
  });
});
