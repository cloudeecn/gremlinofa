/**
 * Virtual Filesystem (VFS) Service
 *
 * A versioned virtual filesystem with tree structure, soft-delete, and orphan tracking.
 * Replaces the flat memory system with SVN-style per-file versioning.
 *
 * Storage layout:
 * - vfs_meta: One row per project containing the entire tree structure
 * - vfs_files: Current content for each file (keyed by fileId)
 * - vfs_versions: Historical snapshots (keyed by fileId_vN)
 *
 * Binary file support:
 * - Binary files store base64-encoded content
 * - VfsNode.isBinary and VfsNode.mime track file type
 * - Text operations (strReplace, insert) blocked on binary files
 * - Changing isBinary or mime orphans the old file
 */

import type { VfsTree, VfsNode, VfsFile, VfsVersion } from '../../protocol/types';
import type { EncryptionCore } from '../encryption/encryptionCore';
import type { GrepDirEntry, GrepFileSource, GrepIgnoreInfo, GrepStat } from './grep/grepTypes';
import type { UnifiedStorage } from '../storage/unifiedStorage';
import { Tables } from '../storage/StorageAdapter';
import { generateUniqueId } from '../../protocol/idGenerator';
import { base64ToArrayBuffer, uint8ArrayToBase64 } from '../../protocol/binaryEncoding';
import {
  normalizePath,
  getParentDir,
  getBasename,
  getPathSegments,
  isRootPath,
  isCoveredByDeleted,
} from '../../engine/lib/vfsPaths';
import { getChildNode, setChildNode } from '../../engine/lib/vfsTreeChildren';

// ============================================================================
// Path Utilities
// ============================================================================
//
// The pure path helpers live in `src/lib/vfsPaths.ts` so frontend code can
// import them without crossing the services boundary. We re-export them
// here so existing internal callers (and the `src/services/vfs/index.ts`
// barrel) keep working unchanged.
export { normalizePath, getParentDir, getBasename, getPathSegments, isRootPath };

/**
 * Resolve a path within a namespace.
 * - No namespace → returns normalizePath(path)
 * - /share and /sharerw paths → bypass namespace, return normalizePath(path)
 * - Otherwise → normalizePath(namespace) + normalizePath(path)
 *
 * Path traversal is mitigated: both path and namespace are normalized
 * (which strips ..) before concatenation.
 */
export function resolveNamespacedPath(path: string, namespace?: string): string {
  const normalized = normalizePath(path);
  if (!namespace) return normalized;
  if (normalized === '/share' || normalized.startsWith('/share/')) return normalized;
  if (normalized === '/sharerw' || normalized.startsWith('/sharerw/')) return normalized;
  const normalizedNs = normalizePath(namespace);
  if (normalizedNs === '/') return normalized;
  // When path normalizes to '/', just return the namespace path
  if (normalized === '/') return normalizedNs;
  return normalizedNs + normalized;
}

/**
 * Check if a path is read-only due to namespace isolation.
 * /share paths are read-only when accessed from a namespace.
 */
export function isNamespacedReadonly(path: string, namespace?: string): boolean {
  if (!namespace) return false;
  const normalized = normalizePath(path);
  return normalized === '/share' || normalized.startsWith('/share/');
}

/** Mount roots that cannot be deleted or renamed */
const MOUNT_ROOTS = ['/share'];

/**
 * Throw if trying to write to a namespace-readonly path.
 * /share is read-only for namespaced callers; /sharerw is not.
 */
export function assertWritable(path: string, namespace?: string): void {
  if (!namespace) return;
  const normalized = normalizePath(path);
  if (normalized === '/share' || normalized.startsWith('/share/')) {
    throw new VfsError(
      `Cannot write to ${normalized}: /share is read-only in namespaced context`,
      'READONLY'
    );
  }
}

/**
 * Throw if trying to delete or rename a structural mount root.
 * Expects a resolved (post-namespace) path.
 */
function assertNotMountRoot(resolvedPath: string): void {
  if (MOUNT_ROOTS.includes(resolvedPath)) {
    throw new VfsError(`Cannot delete or move mount root ${resolvedPath}`, 'INVALID_PATH');
  }
}

// ============================================================================
// Tree Navigation Helpers
// ============================================================================

/**
 * Navigate to a node in the tree by path
 * Returns the node and its parent (for mutation operations)
 */
function navigateToNode(
  tree: VfsTree,
  path: string
): { node: VfsNode | null; parent: VfsNode | VfsTree | null; name: string } {
  const segments = getPathSegments(path);

  if (segments.length === 0) {
    // Root path - tree itself is the "node"
    return { node: null, parent: null, name: '' };
  }

  let current: VfsNode | VfsTree = tree;
  let parent: VfsNode | VfsTree | null = null;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const children: Record<string, VfsNode> | undefined =
      'children' in current ? current.children : undefined;

    const nextNode: VfsNode | undefined = children && getChildNode(children, seg);
    if (!nextNode) {
      return { node: null, parent: null, name: seg };
    }

    parent = current;
    current = nextNode;

    // If we're not at the last segment, the current must be a directory
    if (i < segments.length - 1 && nextNode.type !== 'dir') {
      return { node: null, parent: null, name: seg };
    }
  }

  return {
    node: current as VfsNode,
    parent,
    name: segments[segments.length - 1],
  };
}

/**
 * Get or create parent directory path, creating intermediate dirs as needed
 * Returns the parent node or null if path component is a file
 */
function ensureParentExists(tree: VfsTree, path: string): VfsNode | VfsTree | null {
  const parentPath = getParentDir(path);
  if (parentPath === '/') return tree;

  const segments = getPathSegments(parentPath);
  let current: VfsNode | VfsTree = tree;
  const now = Date.now();

  for (const seg of segments) {
    const children: Record<string, VfsNode> | undefined =
      'children' in current ? current.children : (current as VfsNode).children;
    if (!children) return null;

    let next = getChildNode(children, seg);
    if (!next) {
      next = { type: 'dir', deleted: false, createdAt: now, updatedAt: now, children: {} };
      setChildNode(children, seg, next);
    } else if (next.type === 'dir' && next.deleted) {
      // Restore deleted directory if using it as parent
      next.deleted = false;
      next.updatedAt = now;
    }

    if (next.type !== 'dir') {
      return null; // Path component is a file, can't be parent
    }

    current = next;
  }

  return current;
}

// ============================================================================
// Directory Entry Type
// ============================================================================

export interface DirEntry {
  name: string;
  type: 'file' | 'dir';
  deleted: boolean;
  createdAt: number;
  updatedAt: number;
  size?: number; // For files: content length
}

// ============================================================================
// VFS Error Types
// ============================================================================

export type VfsErrorCode =
  | 'PATH_NOT_FOUND'
  | 'FILE_EXISTS'
  | 'DIR_EXISTS'
  | 'NOT_A_FILE'
  | 'NOT_A_DIRECTORY'
  | 'DIR_NOT_EMPTY'
  | 'IS_DELETED'
  | 'INVALID_PATH'
  | 'DESTINATION_EXISTS'
  | 'STRING_NOT_FOUND'
  | 'STRING_NOT_UNIQUE'
  | 'INVALID_LINE'
  | 'BINARY_FILE'
  | 'READONLY'
  /** Host filesystem failure (permissions, busy); the message is errno-styled. */
  | 'IO_ERROR'
  /** A grep query was rejected (bad pattern, unknown type, malformed field); the message says why. */
  | 'INVALID_QUERY';

export class VfsError extends Error {
  code: VfsErrorCode;

  constructor(message: string, code: VfsErrorCode) {
    super(message);
    this.name = 'VfsError';
    this.code = code;
  }
}

// ============================================================================
// Binary File Support
// ============================================================================

/** Input type for write operations - string for text, ArrayBuffer/Uint8Array for binary */
export type FileContent = string | ArrayBuffer | Uint8Array;

/** Result of reading a file with metadata */
export interface ReadFileResult {
  content: string; // Text content or base64 for binary files
  isBinary: boolean; // Always defined (false for legacy/text)
  mime: string; // 'text/plain' for text, detected mime for binary
  buffer?: ArrayBuffer; // Only present for binary files
}

/** Magic bytes for common binary file types */
const MAGIC_BYTES: Array<{ bytes: number[]; mime: string }> = [
  { bytes: [0xff, 0xd8, 0xff], mime: 'image/jpeg' },
  { bytes: [0x89, 0x50, 0x4e, 0x47], mime: 'image/png' },
  { bytes: [0x47, 0x49, 0x46, 0x38], mime: 'image/gif' },
  { bytes: [0x52, 0x49, 0x46, 0x46], mime: 'image/webp' }, // RIFF header (check WEBP later)
  { bytes: [0x25, 0x50, 0x44, 0x46], mime: 'application/pdf' },
  { bytes: [0x50, 0x4b, 0x03, 0x04], mime: 'application/zip' },
];

/**
 * Detect MIME type from binary data using magic bytes
 */
export function detectMimeFromBuffer(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;

  for (const { bytes: magic, mime } of MAGIC_BYTES) {
    if (bytes.length >= magic.length) {
      let matches = true;
      for (let i = 0; i < magic.length; i++) {
        if (bytes[i] !== magic[i]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        // Special case: RIFF header needs WEBP check at offset 8
        if (mime === 'image/webp' && bytes.length >= 12) {
          if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
            return 'image/webp';
          }
          // RIFF but not WEBP - could be WAV, AVI, etc.
          return 'application/octet-stream';
        }
        return mime;
      }
    }
  }

  return 'application/octet-stream';
}

/**
 * Check if content is binary (ArrayBuffer or Uint8Array)
 */
export function isBinaryContent(content: FileContent): content is ArrayBuffer | Uint8Array {
  return content instanceof ArrayBuffer || content instanceof Uint8Array;
}

function bufferToBase64(data: ArrayBuffer | Uint8Array): string {
  return uint8ArrayToBase64(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
}

export const base64ToBuffer = base64ToArrayBuffer;

// ============================================================================
// Stat / Version / Orphan Result Types
// ============================================================================

export interface VfsStat {
  isFile: boolean;
  isDirectory: boolean;
  size: number; // Content length for files, 0 for directories
  createdAt: number; // Unix timestamp (ms)
  updatedAt: number; // Unix timestamp (ms)
  isBinary: boolean; // true for binary files, false for text/directories
  mime: string; // MIME type (text/plain for text, detected for binary)
}

export interface VersionInfo {
  version: number;
  createdAt: number;
  /** Stored content length, the same measure as `VfsStat.size` (base64 length for binary files in worker mode). */
  size: number;
}

export interface OrphanInfo {
  fileId: string;
  originalPath: string;
  orphanedAt: number;
}

export interface StrReplaceResult {
  editLine: number;
  snippet: string;
}

export interface InsertResult {
  insertedAt: number;
}

/** Per-path outcome of a batch delete; `error` is absent when the path was deleted. */
export interface DeletePathResult {
  path: string;
  error?: { code: VfsErrorCode; message: string };
}

export interface CompactProgress {
  phase: 'scanning' | 'purging-deleted' | 'purging-orphans' | 'pruning-revisions' | 'done';
  current: number;
  total: number;
}

export interface CompactResult {
  purgedNodes: number;
  purgedOrphans: number;
  prunedRevisions: number;
  collapsedFiles: number;
  // Post-compact summary
  treeNodes: number;
  fileCount: number; // live + deleted + orphaned
  totalRevisions: number; // sum of historical revisions across all live files
}

export interface CompactOptions {
  purgeAllDeleted?: boolean;
}

// ============================================================================
// Pure helpers (no storage / encryption deps)
// ============================================================================

const _MS_HOUR_FOR_HELPERS = 3_600_000;
const _MS_DAY_FOR_HELPERS = 86_400_000;
const _MS_WEEK_FOR_HELPERS = 7 * _MS_DAY_FOR_HELPERS;
const _MS_YEAR_FOR_HELPERS = 365 * _MS_DAY_FOR_HELPERS;

interface _VersionEntryForHelpers {
  version: number;
  createdAt: number;
}

/**
 * Format a snippet of content around a line for display (with line numbers).
 * Pure — no storage / encryption deps.
 */
export function formatSnippet(content: string, centerLine: number, contextLines = 3): string {
  const lines = content.split('\n');
  const start = Math.max(0, centerLine - 1 - contextLines);
  const end = Math.min(lines.length, centerLine + contextLines);
  const snippetLines = lines.slice(start, end);

  return snippetLines.map((line, i) => `${String(start + i + 1).padStart(6)}\t${line}`).join('\n');
}

/**
 * Determine which historical versions to keep based on age-tiered retention.
 *
 * Tiers (by age = now - createdAt):
 * - <= 24h: keep all
 * - 24h – 3d: 1 per hour bucket
 * - 3d – 30d: 1 per day bucket
 * - 30d – 1yr: 1 per week bucket
 * - > 1yr: discard
 *
 * For bucketed tiers, the highest version number in each bucket wins. Pure
 * function — no storage / encryption deps.
 */
export function selectVersionsToKeep(
  versions: _VersionEntryForHelpers[],
  now: number
): Set<number> {
  const keep = new Set<number>();

  const hourlyBuckets = new Map<number, _VersionEntryForHelpers>();
  const dailyBuckets = new Map<number, _VersionEntryForHelpers>();
  const weeklyBuckets = new Map<number, _VersionEntryForHelpers>();

  for (const entry of versions) {
    const age = now - entry.createdAt;

    if (age <= _MS_DAY_FOR_HELPERS) {
      keep.add(entry.version);
    } else if (age <= 3 * _MS_DAY_FOR_HELPERS) {
      const bucket = Math.floor(entry.createdAt / _MS_HOUR_FOR_HELPERS);
      const existing = hourlyBuckets.get(bucket);
      if (!existing || entry.version > existing.version) {
        hourlyBuckets.set(bucket, entry);
      }
    } else if (age <= 30 * _MS_DAY_FOR_HELPERS) {
      const bucket = Math.floor(entry.createdAt / _MS_DAY_FOR_HELPERS);
      const existing = dailyBuckets.get(bucket);
      if (!existing || entry.version > existing.version) {
        dailyBuckets.set(bucket, entry);
      }
    } else if (age <= _MS_YEAR_FOR_HELPERS) {
      const bucket = Math.floor(entry.createdAt / _MS_WEEK_FOR_HELPERS);
      const existing = weeklyBuckets.get(bucket);
      if (!existing || entry.version > existing.version) {
        weeklyBuckets.set(bucket, entry);
      }
    }
  }

  for (const entry of hourlyBuckets.values()) keep.add(entry.version);
  for (const entry of dailyBuckets.values()) keep.add(entry.version);
  for (const entry of weeklyBuckets.values()) keep.add(entry.version);

  return keep;
}

// ============================================================================
// VFS Service Factory
// ============================================================================

/**
 * Create a VFS service bound to a `UnifiedStorage` and an `EncryptionCore`.
 *
 * Phase 3 of the singleton-encapsulation refactor: instead of importing
 * `storage` and `encryptionService` from the module-level singletons,
 * `GremlinServer.init()` calls this factory with the per-server instances
 * it built from `InitParams`. The returned service object closes over
 * those instances, so every internal helper (`loadTree`, `saveFile`, ...)
 * and every public method (`createFile`, `readFile`, ...) routes through
 * the injected pair instead of the singletons.
 *
 * Phase 1.5 narrowed the encryption parameter to `EncryptionCore` so the
 * VFS service can never reach for browser-only methods. After Phase 1.65,
 * `EncryptionCore` is the *only* encryption flavor — the legacy
 * main-thread subclass was deleted, so the parameter type is now both
 * the design intent and the only thing that exists.
 */
export function createVfsService(storage: UnifiedStorage, encryptionService: EncryptionCore) {
  /**
   * Decrypted tree JSON per project, keyed by the ciphertext it came from.
   * A load whose record still carries that exact ciphertext skips base64,
   * AES and gunzip. Any other writer (another device on remote storage, a
   * key rotation, an import) produces new ciphertext, so the entry simply
   * misses — no invalidation hooks needed. The JSON string is cached rather
   * than the parsed tree because every op mutates the tree it loads.
   */
  const treeCache = new Map<string, { cipher: string; json: string }>();
  const TREE_CACHE_MAX_PROJECTS = 32;

  function rememberTree(projectId: string, cipher: string, json: string): void {
    treeCache.delete(projectId);
    treeCache.set(projectId, { cipher, json });
    if (treeCache.size > TREE_CACHE_MAX_PROJECTS) {
      const oldest = treeCache.keys().next().value;
      if (oldest !== undefined) treeCache.delete(oldest);
    }
  }

  // ==========================================================================
  // Storage Helpers
  // ==========================================================================

  /**
   * Load VFS tree for a project
   */
  async function loadTree(projectId: string): Promise<VfsTree> {
    const metaId = `vfs_meta_${projectId}`;
    const adapter = storage.getAdapter();
    const record = await adapter.get(Tables.VFS_META, metaId);

    if (!record) {
      treeCache.delete(projectId);
      return { children: {}, orphans: [] };
    }

    try {
      const cached = treeCache.get(projectId);
      let json: string;
      if (cached && cached.cipher === record.encryptedData) {
        json = cached.json;
      } else {
        json = await encryptionService.decryptWithDecompression(record.encryptedData);
        rememberTree(projectId, record.encryptedData, json);
      }
      const tree = JSON.parse(json) as VfsTree;

      // Validate structure
      if (!tree.children || typeof tree.children !== 'object') {
        console.error('[vfsService] Invalid tree structure, returning empty');
        return { children: {}, orphans: [] };
      }

      return tree;
    } catch (error) {
      console.error('[vfsService] Failed to load tree:', error);
      return { children: {}, orphans: [] };
    }
  }

  /**
   * Save VFS tree for a project
   */
  async function saveTree(projectId: string, tree: VfsTree): Promise<void> {
    const metaId = `vfs_meta_${projectId}`;
    const adapter = storage.getAdapter();
    const json = JSON.stringify(tree);
    const encrypted = await encryptionService.encryptWithCompression(json, true);

    await adapter.save(Tables.VFS_META, metaId, encrypted, {
      timestamp: new Date().toISOString(),
      parentId: projectId,
    });
    rememberTree(projectId, encrypted, json);
  }

  /**
   * Load file content from vfs_files
   */
  async function loadFile(fileId: string): Promise<VfsFile | null> {
    const adapter = storage.getAdapter();
    const record = await adapter.get(Tables.VFS_FILES, fileId);

    if (!record) return null;

    try {
      const json = await encryptionService.decryptWithDecompression(record.encryptedData);
      return JSON.parse(json) as VfsFile;
    } catch (error) {
      console.error('[vfsService] Failed to load file:', error);
      return null;
    }
  }

  /**
   * Save file content to vfs_files
   */
  async function saveFile(fileId: string, file: VfsFile, projectId: string): Promise<void> {
    const adapter = storage.getAdapter();
    const encrypted = await encryptionService.encryptWithCompression(JSON.stringify(file), true);

    await adapter.save(Tables.VFS_FILES, fileId, encrypted, {
      timestamp: new Date().toISOString(),
      parentId: projectId,
    });
  }

  /**
   * Delete file content from vfs_files
   */
  async function deleteFileContent(fileId: string): Promise<void> {
    const adapter = storage.getAdapter();
    await adapter.delete(Tables.VFS_FILES, fileId);
  }

  /**
   * Save a version snapshot
   */
  async function saveVersion(
    fileId: string,
    version: number,
    content: string,
    createdAt: number
  ): Promise<void> {
    const versionId = `${fileId}_v${version}`;
    const adapter = storage.getAdapter();

    const versionData: VfsVersion = {
      content,
      version,
      createdAt,
    };

    const encrypted = await encryptionService.encryptWithCompression(
      JSON.stringify(versionData),
      true
    );

    await adapter.save(Tables.VFS_VERSIONS, versionId, encrypted, {
      timestamp: new Date(createdAt).toISOString(),
      parentId: fileId,
    });
  }

  /**
   * Load a version snapshot
   */
  async function loadVersion(fileId: string, version: number): Promise<VfsVersion | null> {
    const versionId = `${fileId}_v${version}`;
    const adapter = storage.getAdapter();
    const record = await adapter.get(Tables.VFS_VERSIONS, versionId);

    if (!record) return null;

    try {
      const json = await encryptionService.decryptWithDecompression(record.encryptedData);
      return JSON.parse(json) as VfsVersion;
    } catch (error) {
      console.error('[vfsService] Failed to load version:', error);
      return null;
    }
  }

  // ============================================================================
  // File Operations
  // ============================================================================

  /**
   * Create a new file
   * @throws VfsError if file exists or parent is not a directory
   */
  async function createFile(
    projectId: string,
    path: string,
    content: string,
    namespace?: string
  ): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const basename = getBasename(normalized);

    if (!basename) {
      throw new VfsError('Cannot create file at root path', 'INVALID_PATH');
    }

    // Check if file already exists
    const { node } = navigateToNode(tree, normalized);
    if (node && !node.deleted) {
      throw new VfsError(`File already exists: ${normalized}`, 'FILE_EXISTS');
    }

    // Ensure parent directory exists
    const parent = ensureParentExists(tree, normalized);
    if (!parent) {
      throw new VfsError(`Parent path is not a directory`, 'NOT_A_DIRECTORY');
    }

    const children = 'children' in parent ? parent.children : (parent as VfsNode).children;
    if (!children) {
      throw new VfsError(`Parent is not a directory`, 'NOT_A_DIRECTORY');
    }

    const now = Date.now();
    const fileId = generateUniqueId('vfs_file');

    // Create file node in tree
    setChildNode(children, basename, {
      type: 'file',
      fileId,
      deleted: false,
      createdAt: now,
      updatedAt: now,
      size: content.length,
    });

    // Save file content (version 1)
    const fileData: VfsFile = {
      content,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    await saveFile(fileId, fileData, projectId);
    await saveTree(projectId, tree);
  }

  /**
   * Read file content
   * @throws VfsError if file not found or is deleted
   */
  async function readFile(projectId: string, path: string, namespace?: string): Promise<string> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (node.type !== 'file') {
      throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
    }

    if (node.deleted) {
      throw new VfsError(`File is deleted: ${normalized}`, 'IS_DELETED');
    }

    const file = await loadFile(node.fileId!);
    if (!file) {
      throw new VfsError(`File content not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    return file.content;
  }

  /**
   * Update file content (creates a new version)
   * @throws VfsError if file not found or is deleted
   */
  async function updateFile(
    projectId: string,
    path: string,
    content: string,
    namespace?: string
  ): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (node.type !== 'file') {
      throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
    }

    if (node.deleted) {
      throw new VfsError(`File is deleted: ${normalized}`, 'IS_DELETED');
    }

    const fileId = node.fileId!;
    const currentFile = await loadFile(fileId);
    if (!currentFile) {
      throw new VfsError(`File content not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    // Save current version to history before updating
    await saveVersion(fileId, currentFile.version, currentFile.content, currentFile.updatedAt);

    const now = Date.now();

    // Update file with new content and incremented version
    const newFile: VfsFile = {
      content,
      version: currentFile.version + 1,
      createdAt: currentFile.createdAt,
      updatedAt: now,
      minStoredVersion: currentFile.minStoredVersion,
    };

    await saveFile(fileId, newFile, projectId);

    node.updatedAt = now;
    node.size = content.length;
    await saveTree(projectId, tree);
  }

  /**
   * Write file content - unified function supporting both text and binary.
   * Creates new file if not exists, updates if exists.
   * Orphans old file if isBinary or mime changes.
   * @param projectId Project ID
   * @param path File path
   * @param content Text string or binary data (ArrayBuffer/Uint8Array)
   * @throws VfsError if path issues
   */
  async function writeFile(
    projectId: string,
    path: string,
    content: FileContent,
    namespace?: string
  ): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const basename = getBasename(normalized);

    if (!basename) {
      throw new VfsError('Cannot write file at root path', 'INVALID_PATH');
    }

    const isBinary = isBinaryContent(content);
    const newMime = isBinary ? detectMimeFromBuffer(content) : 'text/plain';
    const storedContent = isBinary ? bufferToBase64(content) : content;

    const { node } = navigateToNode(tree, normalized);

    if (node && !node.deleted && node.type === 'file') {
      // File exists - check if we need to orphan due to type/mime change
      const oldIsBinary = node.isBinary ?? false;
      const oldMime = node.mime ?? 'text/plain';

      if (oldIsBinary !== isBinary || oldMime !== newMime) {
        // Type or mime changed - orphan the old file and create new
        if (node.fileId) {
          tree.orphans.push({
            fileId: node.fileId,
            originalPath: normalized,
            orphanedAt: Date.now(),
          });
        }

        // Create new file with new type
        const now = Date.now();
        const newFileId = generateUniqueId('vfs_file');

        node.fileId = newFileId;
        node.isBinary = isBinary;
        node.mime = newMime;
        node.updatedAt = now;
        node.size = storedContent.length;

        const fileData: VfsFile = {
          content: storedContent,
          version: 1,
          createdAt: now,
          updatedAt: now,
        };

        await saveFile(newFileId, fileData, projectId);
        await saveTree(projectId, tree);
        return;
      }

      // Same type - normal update
      const fileId = node.fileId!;
      const currentFile = await loadFile(fileId);
      if (!currentFile) {
        throw new VfsError(`File content not found: ${normalized}`, 'PATH_NOT_FOUND');
      }

      await saveVersion(fileId, currentFile.version, currentFile.content, currentFile.updatedAt);

      const now = Date.now();
      const newFile: VfsFile = {
        content: storedContent,
        version: currentFile.version + 1,
        createdAt: currentFile.createdAt,
        updatedAt: now,
        minStoredVersion: currentFile.minStoredVersion,
      };

      await saveFile(fileId, newFile, projectId);
      node.updatedAt = now;
      node.size = storedContent.length;
      await saveTree(projectId, tree);
      return;
    }

    // File doesn't exist or is deleted - create new
    const parent = ensureParentExists(tree, normalized);
    if (!parent) {
      throw new VfsError(`Parent path is not a directory`, 'NOT_A_DIRECTORY');
    }

    const children = 'children' in parent ? parent.children : (parent as VfsNode).children;
    if (!children) {
      throw new VfsError(`Parent is not a directory`, 'NOT_A_DIRECTORY');
    }

    const now = Date.now();
    const fileId = generateUniqueId('vfs_file');

    setChildNode(children, basename, {
      type: 'file',
      fileId,
      deleted: false,
      createdAt: now,
      updatedAt: now,
      isBinary,
      mime: newMime,
      size: storedContent.length,
    });

    const fileData: VfsFile = {
      content: storedContent,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };

    await saveFile(fileId, fileData, projectId);
    await saveTree(projectId, tree);
  }

  /**
   * Read file with metadata including binary flag and mime type.
   * For binary files, returns base64 content and ArrayBuffer.
   * @throws VfsError if file not found or is deleted
   */
  async function readFileWithMeta(
    projectId: string,
    path: string,
    namespace?: string
  ): Promise<ReadFileResult> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (node.type !== 'file') {
      throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
    }

    if (node.deleted) {
      throw new VfsError(`File is deleted: ${normalized}`, 'IS_DELETED');
    }

    const file = await loadFile(node.fileId!);
    if (!file) {
      throw new VfsError(`File content not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    const isBinary = node.isBinary ?? false;
    const mime = node.mime ?? (isBinary ? 'application/octet-stream' : 'text/plain');

    if (isBinary) {
      return {
        content: file.content, // base64
        isBinary: true,
        mime,
        buffer: base64ToBuffer(file.content),
      };
    }

    return {
      content: file.content,
      isBinary: false,
      mime,
    };
  }

  /**
   * Append text to a file in a single tree + content load, creating the file
   * (and any missing parent directories) when it doesn't exist. The
   * pre-append content is kept as a version, like any other update.
   * @throws VfsError on binary files, directories, or a non-directory parent
   */
  async function appendFile(
    projectId: string,
    path: string,
    text: string,
    namespace?: string
  ): Promise<{ created: boolean }> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const basename = getBasename(normalized);

    if (!basename) {
      throw new VfsError('Cannot write file at root path', 'INVALID_PATH');
    }

    const { node } = navigateToNode(tree, normalized);
    const now = Date.now();

    if (node && !node.deleted) {
      if (node.type !== 'file') {
        throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
      }
      if (node.isBinary) {
        throw new VfsError(`Cannot append to binary file: ${normalized}`, 'BINARY_FILE');
      }

      const fileId = node.fileId!;
      const currentFile = await loadFile(fileId);
      if (!currentFile) {
        throw new VfsError(`File content not found: ${normalized}`, 'PATH_NOT_FOUND');
      }

      await saveVersion(fileId, currentFile.version, currentFile.content, currentFile.updatedAt);

      const content = currentFile.content + text;
      await saveFile(
        fileId,
        {
          content,
          version: currentFile.version + 1,
          createdAt: currentFile.createdAt,
          updatedAt: now,
          minStoredVersion: currentFile.minStoredVersion,
        },
        projectId
      );
      node.updatedAt = now;
      node.size = content.length;
      await saveTree(projectId, tree);
      return { created: false };
    }

    const parent = ensureParentExists(tree, normalized);
    const children = parent && ('children' in parent ? parent.children : undefined);
    if (!children) {
      throw new VfsError(`Parent path is not a directory`, 'NOT_A_DIRECTORY');
    }

    const fileId = generateUniqueId('vfs_file');
    setChildNode(children, basename, {
      type: 'file',
      fileId,
      deleted: false,
      createdAt: now,
      updatedAt: now,
      isBinary: false,
      mime: 'text/plain',
      size: text.length,
    });

    await saveFile(
      fileId,
      { content: text, version: 1, createdAt: now, updatedAt: now },
      projectId
    );
    await saveTree(projectId, tree);
    return { created: true };
  }

  /**
   * Soft-delete a file (marks as deleted, content preserved)
   * @throws VfsError if file not found
   */
  async function deleteFile(projectId: string, path: string, namespace?: string): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    assertNotMountRoot(normalized);
    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (node.type !== 'file') {
      throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
    }

    if (node.deleted) {
      // Already deleted - no-op
      return;
    }

    node.deleted = true;
    node.updatedAt = Date.now();

    await saveTree(projectId, tree);
  }

  // ============================================================================
  // Directory Operations
  // ============================================================================

  /**
   * Create a directory, creating missing parents along the way.
   * @param recursive If true, an existing directory is a no-op (like `mkdir -p`)
   * @throws VfsError if a file sits at the path, or the directory exists and !recursive
   */
  async function mkdir(
    projectId: string,
    path: string,
    namespace?: string,
    recursive = false
  ): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const basename = getBasename(normalized);

    if (!basename) {
      if (recursive) return; // root always exists
      throw new VfsError('Cannot create directory at root', 'INVALID_PATH');
    }

    // Check if path already exists
    const { node } = navigateToNode(tree, normalized);
    if (node && !node.deleted) {
      if (node.type === 'dir') {
        if (recursive) return;
        throw new VfsError(`Directory already exists: ${normalized}`, 'DIR_EXISTS');
      } else {
        throw new VfsError(`File exists at path: ${normalized}`, 'FILE_EXISTS');
      }
    }

    // Ensure parent exists
    const parent = ensureParentExists(tree, normalized);
    if (!parent) {
      throw new VfsError(`Parent path is not a directory`, 'NOT_A_DIRECTORY');
    }

    const children = 'children' in parent ? parent.children : (parent as VfsNode).children;
    if (!children) {
      throw new VfsError(`Parent is not a directory`, 'NOT_A_DIRECTORY');
    }

    const now = Date.now();
    setChildNode(children, basename, {
      type: 'dir',
      deleted: false,
      createdAt: now,
      updatedAt: now,
      children: {},
    });

    await saveTree(projectId, tree);
  }

  /**
   * Remove a directory (soft-delete)
   * @param recursive If true, delete all contents. If false, error if not empty.
   * @throws VfsError if not a directory or (if not recursive) not empty
   */
  async function rmdir(
    projectId: string,
    path: string,
    recursive = false,
    namespace?: string
  ): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    assertNotMountRoot(normalized);

    if (isRootPath(normalized)) {
      throw new VfsError('Cannot delete root directory', 'INVALID_PATH');
    }

    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (node.type !== 'dir') {
      throw new VfsError(`Not a directory: ${normalized}`, 'NOT_A_DIRECTORY');
    }

    if (node.deleted) {
      // Already deleted
      return;
    }

    // Check if empty (only non-deleted children count)
    const children = node.children || {};
    const activeChildren = Object.values(children).filter(c => !c.deleted);

    if (activeChildren.length > 0 && !recursive) {
      throw new VfsError(`Directory not empty: ${normalized}`, 'DIR_NOT_EMPTY');
    }

    // Recursively mark all descendants as deleted
    const markDeleted = (n: VfsNode, now: number) => {
      n.deleted = true;
      n.updatedAt = now;
      if (n.children) {
        for (const child of Object.values(n.children)) {
          markDeleted(child, now);
        }
      }
    };

    markDeleted(node, Date.now());
    await saveTree(projectId, tree);
  }

  /**
   * Read directory contents
   * @param includeDeleted If true, include soft-deleted entries
   * @throws VfsError if path not found or not a directory
   */
  async function readDir(
    projectId: string,
    path: string,
    includeDeleted = false,
    namespace?: string
  ): Promise<DirEntry[]> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);

    let children: Record<string, VfsNode>;

    if (isRootPath(normalized)) {
      children = tree.children ?? {};
    } else {
      const { node } = navigateToNode(tree, normalized);

      if (!node) {
        throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
      }

      if (node.type !== 'dir') {
        throw new VfsError(`Not a directory: ${normalized}`, 'NOT_A_DIRECTORY');
      }

      if (node.deleted) {
        throw new VfsError(`Directory is deleted: ${normalized}`, 'IS_DELETED');
      }

      children = node.children || {};
    }

    const entries: DirEntry[] = [];
    let backfilled = false;

    for (const [name, child] of Object.entries(children)) {
      if (!includeDeleted && child.deleted) continue;

      const entry: DirEntry = {
        name,
        type: child.type,
        deleted: child.deleted,
        createdAt: child.createdAt,
        updatedAt: child.updatedAt,
      };

      if (child.type === 'file' && child.fileId) {
        if (child.size === undefined) {
          // Node predates `size`: read it once and remember it in the tree.
          const file = await loadFile(child.fileId);
          if (file) {
            child.size = file.content.length;
            backfilled = true;
          }
        }
        if (child.size) entry.size = child.size;
      }

      entries.push(entry);
    }

    if (backfilled) await saveTree(projectId, tree);

    // Sort: directories first, then by name
    entries.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === 'dir' ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });

    return entries;
  }

  /**
   * Soft-delete many paths with one tree load and one tree save.
   *
   * Best-effort: each path gets its own result, and a failure doesn't stop
   * the rest. A path under one already deleted in this batch counts as
   * deleted. Missing and previously soft-deleted paths are PATH_NOT_FOUND;
   * a directory without `recursive` is NOT_A_FILE.
   */
  async function deletePaths(
    projectId: string,
    paths: string[],
    recursive: boolean,
    namespace?: string
  ): Promise<DeletePathResult[]> {
    const tree = await loadTree(projectId);
    const deletedNow = new Set<string>();
    const now = Date.now();
    const results: DeletePathResult[] = [];

    const markDeleted = (n: VfsNode) => {
      n.deleted = true;
      n.updatedAt = now;
      if (n.children) {
        for (const child of Object.values(n.children)) markDeleted(child);
      }
    };

    for (const path of paths) {
      try {
        assertWritable(path, namespace);
        const normalized = resolveNamespacedPath(path, namespace);
        if (isCoveredByDeleted(normalized, deletedNow)) {
          results.push({ path });
          continue;
        }
        // The caller's root — the namespace root when namespaced — stays put.
        if (isRootPath(path) || isRootPath(normalized)) {
          throw new VfsError('Cannot delete root directory', 'INVALID_PATH');
        }
        assertNotMountRoot(normalized);

        const { node } = navigateToNode(tree, normalized);
        if (!node || node.deleted) {
          throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
        }
        if (node.type === 'dir' && !recursive) {
          throw new VfsError(`Is a directory: ${normalized}`, 'NOT_A_FILE');
        }

        markDeleted(node);
        deletedNow.add(normalized);
        results.push({ path });
      } catch (error) {
        if (!(error instanceof VfsError)) throw error;
        results.push({ path, error: { code: error.code, message: error.message } });
      }
    }

    if (deletedNow.size > 0) await saveTree(projectId, tree);
    return results;
  }

  // ============================================================================
  // Rename / Move
  // ============================================================================

  /**
   * Rename or move a file/directory
   * Handles orphan creation when displacing a soft-deleted node
   * @throws VfsError if source not found or destination exists (and not deleted)
   */
  async function rename(
    projectId: string,
    oldPath: string,
    newPath: string,
    namespace?: string,
    overwrite?: boolean
  ): Promise<void> {
    assertWritable(oldPath, namespace);
    assertWritable(newPath, namespace);
    const tree = await loadTree(projectId);
    const oldNormalized = resolveNamespacedPath(oldPath, namespace);
    const newNormalized = resolveNamespacedPath(newPath, namespace);
    assertNotMountRoot(oldNormalized);
    assertNotMountRoot(newNormalized);

    if (oldNormalized === newNormalized) return; // No-op

    if (isRootPath(oldNormalized)) {
      throw new VfsError('Cannot rename root', 'INVALID_PATH');
    }

    // Get source node
    const {
      node: sourceNode,
      parent: sourceParent,
      name: sourceName,
    } = navigateToNode(tree, oldNormalized);

    if (!sourceNode) {
      throw new VfsError(`Source not found: ${oldNormalized}`, 'PATH_NOT_FOUND');
    }

    if (sourceNode.deleted) {
      throw new VfsError(`Source is deleted: ${oldNormalized}`, 'IS_DELETED');
    }

    // Check destination
    const {
      node: destNode,
      parent: _destParent,
      name: destName,
    } = navigateToNode(tree, newNormalized);

    // Ensure destination parent exists
    const actualDestParent = ensureParentExists(tree, newNormalized);
    if (!actualDestParent) {
      throw new VfsError(`Destination parent is not a directory`, 'NOT_A_DIRECTORY');
    }

    const destChildren =
      'children' in actualDestParent
        ? actualDestParent.children
        : (actualDestParent as VfsNode).children;
    if (!destChildren) {
      throw new VfsError(`Destination parent is not a directory`, 'NOT_A_DIRECTORY');
    }

    // Handle destination collision
    if (destNode) {
      if (!destNode.deleted && !overwrite) {
        throw new VfsError(`Destination already exists: ${newNormalized}`, 'DESTINATION_EXISTS');
      }

      // Orphan file data (covers both soft-deleted and overwrite cases)
      if (destNode.type === 'file' && destNode.fileId) {
        tree.orphans.push({
          fileId: destNode.fileId,
          originalPath: newNormalized,
          orphanedAt: Date.now(),
        });
      }
      delete destChildren[destName];
    }

    // Remove from source parent
    const sourceChildren =
      sourceParent && 'children' in sourceParent
        ? sourceParent.children
        : sourceParent && (sourceParent as VfsNode).children;

    if (sourceChildren) {
      delete sourceChildren[sourceName];
    }

    // Add to destination
    sourceNode.updatedAt = Date.now();
    setChildNode(destChildren, getBasename(newNormalized), sourceNode);

    await saveTree(projectId, tree);
  }

  // ============================================================================
  // Existence Checks
  // ============================================================================

  /**
   * Check if a path exists (and is not deleted)
   */
  async function exists(projectId: string, path: string, namespace?: string): Promise<boolean> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);

    if (isRootPath(normalized)) return true;

    const { node } = navigateToNode(tree, normalized);
    return node !== null && !node.deleted;
  }

  /**
   * Check if path is a file
   */
  async function isFile(projectId: string, path: string, namespace?: string): Promise<boolean> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);
    return node !== null && node.type === 'file' && !node.deleted;
  }

  /**
   * Check if path is a directory
   */
  async function isDirectory(
    projectId: string,
    path: string,
    namespace?: string
  ): Promise<boolean> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);

    if (isRootPath(normalized)) return true;

    const { node } = navigateToNode(tree, normalized);
    return node !== null && node.type === 'dir' && !node.deleted;
  }

  // ============================================================================
  // Restore Operations
  // ============================================================================

  /**
   * Restore a soft-deleted file or directory
   * @throws VfsError if path not found or not deleted
   */
  async function restore(projectId: string, path: string, namespace?: string): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (!node.deleted) {
      // Not deleted - no-op
      return;
    }

    node.deleted = false;
    node.updatedAt = Date.now();

    // If it's a directory, we only restore the directory itself, not children
    // (children can be restored individually)

    await saveTree(projectId, tree);
  }

  // ============================================================================
  // Hard Delete (Permanent)
  // ============================================================================

  /**
   * Permanently delete a file/directory and all its versions
   * Only works on soft-deleted items
   * @throws VfsError if not deleted
   */
  async function purge(projectId: string, path: string, namespace?: string): Promise<void> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node, parent, name } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (!node.deleted) {
      throw new VfsError(`Cannot purge non-deleted item: ${normalized}`, 'INVALID_PATH');
    }

    // Collect all fileIds to purge (including nested for directories)
    const fileIds: string[] = [];
    const collectFileIds = (n: VfsNode) => {
      if (n.type === 'file' && n.fileId) {
        fileIds.push(n.fileId);
      }
      if (n.children) {
        for (const child of Object.values(n.children)) {
          collectFileIds(child);
        }
      }
    };
    collectFileIds(node);

    // Delete file contents and versions
    const adapter = storage.getAdapter();
    for (const fileId of fileIds) {
      await deleteFileContent(fileId);
      // Delete all versions
      await adapter.deleteMany(Tables.VFS_VERSIONS, { parentId: fileId });
    }

    // Remove from tree
    const parentChildren =
      parent && 'children' in parent ? parent.children : parent && (parent as VfsNode).children;
    if (parentChildren && name) {
      delete parentChildren[name];
    }

    await saveTree(projectId, tree);
  }

  // ============================================================================
  // Project-level Operations
  // ============================================================================

  /**
   * Clear all VFS data for a project
   */
  async function clearVfs(projectId: string): Promise<void> {
    const adapter = storage.getAdapter();

    // Collect file IDs so we can delete their versions
    const fileIds: string[] = [];
    let afterId: string | undefined;
    while (true) {
      const page = await adapter.exportPaginated(Tables.VFS_FILES, afterId, ['id', 'parentId']);
      for (const row of page.rows) {
        if (row.parentId === projectId && row.id) fileIds.push(row.id);
      }
      if (!page.hasMore) break;
      afterId = page.rows[page.rows.length - 1]?.id;
    }

    // Delete versions for each file
    for (const fileId of fileIds) {
      await adapter.deleteMany(Tables.VFS_VERSIONS, { parentId: fileId });
    }

    // Delete files and meta
    await adapter.deleteMany(Tables.VFS_FILES, { parentId: projectId });
    const metaId = `vfs_meta_${projectId}`;
    await adapter.delete(Tables.VFS_META, metaId);
    treeCache.delete(projectId);
  }

  /**
   * Check if a project has any VFS data
   */
  async function hasVfs(projectId: string): Promise<boolean> {
    const adapter = storage.getAdapter();
    const metaId = `vfs_meta_${projectId}`;
    const record = await adapter.get(Tables.VFS_META, metaId);
    return record !== null;
  }

  // ============================================================================
  // Stat Operation
  // ============================================================================

  /**
   * Get stat information for a path
   * @throws VfsError if path not found or is deleted
   */
  async function stat(projectId: string, path: string, namespace?: string): Promise<VfsStat> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);

    // Handle root directory
    if (isRootPath(normalized)) {
      return {
        isFile: false,
        isDirectory: true,
        size: 0,
        createdAt: 0,
        updatedAt: 0,
        isBinary: false,
        mime: 'application/x-directory',
      };
    }

    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    if (node.deleted) {
      throw new VfsError(`Path is deleted: ${normalized}`, 'IS_DELETED');
    }

    const isFileNode = node.type === 'file';
    const isDirectoryNode = node.type === 'dir';

    let size = 0;
    if (isFileNode && node.fileId) {
      if (node.size !== undefined) {
        size = node.size;
      } else {
        const file = await loadFile(node.fileId);
        if (file) size = file.content.length;
      }
    }

    const isBinary = isFileNode ? (node.isBinary ?? false) : false;
    const mime = isFileNode
      ? (node.mime ?? (isBinary ? 'application/octet-stream' : 'text/plain'))
      : 'application/x-directory';

    return {
      isFile: isFileNode,
      isDirectory: isDirectoryNode,
      size,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      isBinary,
      mime,
    };
  }

  /**
   * Get file metadata (version, timestamps, minStoredVersion) without loading content
   */
  async function getFileMeta(
    projectId: string,
    path: string,
    namespace?: string
  ): Promise<{
    version: number;
    createdAt: number;
    updatedAt: number;
    minStoredVersion: number;
    storedVersionCount: number;
  } | null> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node || node.type !== 'file' || node.deleted || !node.fileId) {
      return null;
    }

    const file = await loadFile(node.fileId);
    if (!file) return null;

    const minStoredVersion = file.minStoredVersion ?? 1;
    const storedVersionCount = file.version - minStoredVersion + 1;

    return {
      version: file.version,
      createdAt: file.createdAt,
      updatedAt: file.updatedAt,
      minStoredVersion,
      storedVersionCount,
    };
  }

  /**
   * Get fileId for a path (internal use for versioning)
   */
  async function getFileId(
    projectId: string,
    path: string,
    namespace?: string
  ): Promise<string | null> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node || node.type !== 'file' || !node.fileId) {
      return null;
    }

    return node.fileId;
  }

  // ============================================================================
  // Versioning Operations
  // ============================================================================

  /**
   * Get content of a specific version
   * @param _projectId Project ID (reserved for future use)
   * @param fileId The file's stable UUID
   * @param version Version number (1 = first version)
   * @returns Content string or null if version not found
   */
  async function getVersion(
    _projectId: string,
    fileId: string,
    version: number
  ): Promise<string | null> {
    if (version < 1) return null;

    // Try the version table first (historical versions).
    const versionData = await loadVersion(fileId, version);
    if (versionData) return versionData.content;

    // Not in version table — might be the current version (stored in
    // vfs_files, not vfs_versions). Fall back to loadFile only when the
    // version table lookup misses.
    const currentFile = await loadFile(fileId);
    if (currentFile && version === currentFile.version) {
      return currentFile.content;
    }

    return null;
  }

  /**
   * Content of version `version` of the file at `path`, typed like
   * `readFileWithMeta`. A file keeps one type for its whole history (a type
   * change orphans it), so the node's `isBinary` / `mime` hold for every version.
   * Null when that version isn't stored.
   */
  async function readVersion(
    projectId: string,
    path: string,
    version: number,
    namespace?: string
  ): Promise<ReadFileResult | null> {
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node) throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    if (node.type !== 'file') throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
    if (node.deleted) throw new VfsError(`File is deleted: ${normalized}`, 'IS_DELETED');

    const content = await getVersion(projectId, node.fileId!, version);
    if (content === null) return null;

    const isBinary = node.isBinary ?? false;
    if (!isBinary) return { content, isBinary: false, mime: 'text/plain' };
    return {
      content,
      isBinary: true,
      mime: node.mime ?? 'application/octet-stream',
      buffer: base64ToBuffer(content),
    };
  }

  /**
   * List all versions of a file
   * @param _projectId Project ID (reserved for future use)
   * @param fileId The file's stable UUID
   * @returns Array of version info, sorted by version (ascending)
   */
  async function listVersions(_projectId: string, fileId: string): Promise<VersionInfo[]> {
    const currentFile = await loadFile(fileId);
    if (!currentFile) return [];

    const versions: VersionInfo[] = [];

    // Historical versions (1 to currentVersion - 1)
    for (let v = 1; v < currentFile.version; v++) {
      const versionData = await loadVersion(fileId, v);
      if (versionData) {
        versions.push({
          version: versionData.version,
          createdAt: versionData.createdAt,
          size: versionData.content.length,
        });
      }
    }

    // Current version
    versions.push({
      version: currentFile.version,
      createdAt: currentFile.updatedAt,
      size: currentFile.content.length,
    });

    return versions;
  }

  /**
   * Drop old versions of a file, keeping only the most recent N versions
   * @param projectId Project ID
   * @param fileId The file's stable UUID
   * @param keepCount Number of versions to keep (default: 10)
   * @returns Number of versions deleted
   */
  async function dropOldVersions(
    projectId: string,
    fileId: string,
    keepCount = 10
  ): Promise<number> {
    const currentFile = await loadFile(fileId);
    if (!currentFile) return 0;

    const totalVersions = currentFile.version;
    if (totalVersions <= keepCount) return 0;

    // Delete versions 1 to (totalVersions - keepCount)
    // Current version is in vfs_files, historical are in vfs_versions
    const deleteUpTo = totalVersions - keepCount;
    const newMinStoredVersion = deleteUpTo + 1;
    const adapter = storage.getAdapter();
    let deleted = 0;

    for (let v = 1; v <= deleteUpTo; v++) {
      const versionId = `${fileId}_v${v}`;
      try {
        await adapter.delete(Tables.VFS_VERSIONS, versionId);
        deleted++;
      } catch {
        // Version might not exist (e.g., already deleted)
      }
    }

    // Update minStoredVersion in the file metadata
    if (deleted > 0) {
      const updatedFile: VfsFile = {
        ...currentFile,
        minStoredVersion: newMinStoredVersion,
      };
      await saveFile(fileId, updatedFile, projectId);
    }

    return deleted;
  }

  // ============================================================================
  // Orphan Management
  // ============================================================================

  /**
   * List all orphaned files for a project
   * Orphans are files displaced by rename operations
   */
  async function listOrphans(projectId: string): Promise<OrphanInfo[]> {
    const tree = await loadTree(projectId);
    return tree.orphans.map(o => ({
      fileId: o.fileId,
      originalPath: o.originalPath,
      orphanedAt: o.orphanedAt,
    }));
  }

  /**
   * Restore an orphaned file to a new path
   * @param projectId Project ID
   * @param fileId The orphan's fileId
   * @param targetPath Path to restore the file to
   * @throws VfsError if orphan not found, target exists, or target parent invalid
   */
  async function restoreOrphan(
    projectId: string,
    fileId: string,
    targetPath: string,
    namespace?: string
  ): Promise<void> {
    assertWritable(targetPath, namespace);
    const tree = await loadTree(projectId);

    // Find the orphan
    const orphanIndex = tree.orphans.findIndex(o => o.fileId === fileId);
    if (orphanIndex === -1) {
      throw new VfsError(`Orphan not found: ${fileId}`, 'PATH_NOT_FOUND');
    }

    const normalized = resolveNamespacedPath(targetPath, namespace);
    const basename = getBasename(normalized);

    if (!basename) {
      throw new VfsError('Cannot restore to root path', 'INVALID_PATH');
    }

    // Check if target already exists
    const { node: existingNode } = navigateToNode(tree, normalized);
    if (existingNode && !existingNode.deleted) {
      throw new VfsError(`Target path already exists: ${normalized}`, 'DESTINATION_EXISTS');
    }

    // Ensure parent directory exists
    const parent = ensureParentExists(tree, normalized);
    if (!parent) {
      throw new VfsError(`Parent path is not a directory`, 'NOT_A_DIRECTORY');
    }

    const children = 'children' in parent ? parent.children : (parent as VfsNode).children;
    if (!children) {
      throw new VfsError(`Parent is not a directory`, 'NOT_A_DIRECTORY');
    }

    // Load the orphan's file data to get timestamps
    const file = await loadFile(fileId);
    if (!file) {
      throw new VfsError(`Orphan file data not found: ${fileId}`, 'PATH_NOT_FOUND');
    }

    const now = Date.now();

    // If there's a deleted node at target, remove it (it was already displaced or will be lost)
    if (existingNode && existingNode.deleted) {
      delete children[basename];
    }

    // Create new node pointing to the orphan's fileId
    setChildNode(children, basename, {
      type: 'file',
      fileId,
      deleted: false,
      createdAt: file.createdAt,
      updatedAt: now,
      size: file.content.length,
    });

    // Remove from orphans list
    tree.orphans.splice(orphanIndex, 1);

    await saveTree(projectId, tree);
  }

  /**
   * Permanently delete an orphaned file and all its versions
   * @param projectId Project ID
   * @param fileId The orphan's fileId
   * @throws VfsError if orphan not found
   */
  async function purgeOrphan(projectId: string, fileId: string): Promise<void> {
    const tree = await loadTree(projectId);

    // Find the orphan
    const orphanIndex = tree.orphans.findIndex(o => o.fileId === fileId);
    if (orphanIndex === -1) {
      throw new VfsError(`Orphan not found: ${fileId}`, 'PATH_NOT_FOUND');
    }

    // Delete file content
    await deleteFileContent(fileId);

    // Delete all versions
    const adapter = storage.getAdapter();
    await adapter.deleteMany(Tables.VFS_VERSIONS, { parentId: fileId });

    // Remove from orphans list
    tree.orphans.splice(orphanIndex, 1);

    await saveTree(projectId, tree);
  }

  // ============================================================================
  // Text Editing Operations (for LLM-style edits)
  // ============================================================================

  /**
   * Count occurrences of a substring in content
   */
  function countOccurrences(content: string, searchStr: string): number {
    let count = 0;
    let pos = 0;
    while ((pos = content.indexOf(searchStr, pos)) !== -1) {
      count++;
      pos += searchStr.length;
    }
    return count;
  }

  /**
   * Find all line numbers where a string starts (1-indexed)
   */
  function findOccurrenceLines(content: string, searchStr: string): number[] {
    const lines: number[] = [];
    let pos = 0;
    while ((pos = content.indexOf(searchStr, pos)) !== -1) {
      const lineNum = content.substring(0, pos).split('\n').length;
      lines.push(lineNum);
      pos += searchStr.length;
    }
    return lines;
  }

  /**
   * Replace a unique string in a file (LLM-style str_replace)
   * Requires exactly one occurrence of oldStr - ensures precise edits.
   * @param projectId Project ID
   * @param path File path
   * @param oldStr String to find (must be unique)
   * @param newStr Replacement string
   * @returns Edit location info with snippet
   * @throws VfsError if string not found, not unique, or file issues
   */
  async function strReplace(
    projectId: string,
    path: string,
    oldStr: string,
    newStr: string,
    namespace?: string
  ): Promise<StrReplaceResult> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }
    if (node.type !== 'file') {
      throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
    }
    if (node.deleted) {
      throw new VfsError(`File is deleted: ${normalized}`, 'IS_DELETED');
    }
    if (node.isBinary) {
      throw new VfsError(`Binary file: ${normalized}`, 'BINARY_FILE');
    }

    const fileId = node.fileId!;
    const currentFile = await loadFile(fileId);
    if (!currentFile) {
      throw new VfsError(`File content not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    const content = currentFile.content;
    const occurrences = countOccurrences(content, oldStr);

    if (occurrences === 0) {
      throw new VfsError(
        `String not found in ${normalized}: "${oldStr.slice(0, 50)}${oldStr.length > 50 ? '...' : ''}"`,
        'STRING_NOT_FOUND'
      );
    }

    if (occurrences > 1) {
      const lineNumbers = findOccurrenceLines(content, oldStr);
      throw new VfsError(
        `Multiple occurrences (${occurrences}) found in lines: ${lineNumbers.join(', ')}`,
        'STRING_NOT_UNIQUE'
      );
    }

    // Find line where replacement occurs
    const replacePos = content.indexOf(oldStr);
    const editLine = content.substring(0, replacePos).split('\n').length;

    // Perform replacement
    const newContent =
      content.substring(0, replacePos) + newStr + content.substring(replacePos + oldStr.length);

    // Save current version to history, then update file
    await saveVersion(fileId, currentFile.version, currentFile.content, currentFile.updatedAt);

    const now = Date.now();
    const newFile: VfsFile = {
      content: newContent,
      version: currentFile.version + 1,
      createdAt: currentFile.createdAt,
      updatedAt: now,
      minStoredVersion: currentFile.minStoredVersion,
    };

    await saveFile(fileId, newFile, projectId);
    node.updatedAt = now;
    node.size = newContent.length;
    await saveTree(projectId, tree);

    return {
      editLine,
      snippet: formatSnippet(newContent, editLine),
    };
  }

  /**
   * Insert text at a specific line (LLM-style insert)
   * @param projectId Project ID
   * @param path File path
   * @param insertLine Line number to insert at (0-indexed: 0 = before first line)
   * @param insertText Text to insert
   * @returns Insert location info
   * @throws VfsError if line invalid or file issues
   */
  async function insert(
    projectId: string,
    path: string,
    insertLine: number,
    insertText: string,
    namespace?: string
  ): Promise<InsertResult> {
    assertWritable(path, namespace);
    const tree = await loadTree(projectId);
    const normalized = resolveNamespacedPath(path, namespace);
    const { node } = navigateToNode(tree, normalized);

    if (!node) {
      throw new VfsError(`Path not found: ${normalized}`, 'PATH_NOT_FOUND');
    }
    if (node.type !== 'file') {
      throw new VfsError(`Not a file: ${normalized}`, 'NOT_A_FILE');
    }
    if (node.deleted) {
      throw new VfsError(`File is deleted: ${normalized}`, 'IS_DELETED');
    }
    if (node.isBinary) {
      throw new VfsError(`Binary file: ${normalized}`, 'BINARY_FILE');
    }

    const fileId = node.fileId!;
    const currentFile = await loadFile(fileId);
    if (!currentFile) {
      throw new VfsError(`File content not found: ${normalized}`, 'PATH_NOT_FOUND');
    }

    const content = currentFile.content;
    const lines = content.split('\n');
    const nLines = lines.length;

    // insertLine is 0-indexed for insertion: 0 means before first line
    if (insertLine < 0 || insertLine > nLines) {
      throw new VfsError(
        `Invalid line ${insertLine} in ${normalized}. Valid range: [0, ${nLines}]`,
        'INVALID_LINE'
      );
    }

    // Insert the text at the specified line
    const textLines = insertText.split('\n');
    lines.splice(insertLine, 0, ...textLines);
    const newContent = lines.join('\n');

    // Save current version to history, then update file
    await saveVersion(fileId, currentFile.version, currentFile.content, currentFile.updatedAt);

    const now = Date.now();
    const newFile: VfsFile = {
      content: newContent,
      version: currentFile.version + 1,
      createdAt: currentFile.createdAt,
      updatedAt: now,
      minStoredVersion: currentFile.minStoredVersion,
    };

    await saveFile(fileId, newFile, projectId);
    node.updatedAt = now;
    node.size = newContent.length;
    await saveTree(projectId, tree);

    return {
      insertedAt: insertLine,
    };
  }

  // ============================================================================
  // Compact Project — Version Retention & Cleanup
  // ============================================================================
  //
  // `selectVersionsToKeep` is hoisted to module scope (above the factory)
  // so frontend tests can call it without instantiating a service. The
  // local `MS_*` constants below are unused now that the helper is
  // hoisted; the week-old cutoff for `compactProject` re-derives them
  // inline.

  const MS_WEEK = 7 * 86_400_000;

  /**
   * Compact a project's VFS: purge stale deleted nodes and orphans,
   * then prune old file versions using tiered retention.
   */
  async function compactProject(
    projectId: string,
    onProgress?: (progress: CompactProgress) => void,
    options?: CompactOptions
  ): Promise<CompactResult> {
    const now = Date.now();
    const oneWeekAgo = now - MS_WEEK;
    const purgeAllDeleted = options?.purgeAllDeleted ?? false;

    // --- Stage A: Scan ---
    onProgress?.({ phase: 'scanning', current: 0, total: 0 });

    interface DeletedNodeInfo {
      path: string;
    }
    interface OrphanInfo {
      fileId: string;
    }
    interface LiveFileInfo {
      fileId: string;
    }

    const deletedNodes: DeletedNodeInfo[] = [];
    const staleOrphans: OrphanInfo[] = [];
    const liveFiles: LiveFileInfo[] = [];

    const tree = await loadTree(projectId);

    // Walk tree to find outermost deleted nodes older than 1 week
    const walkForDeleted = (node: VfsNode | VfsTree, pathPrefix: string) => {
      const children = 'children' in node ? node.children : undefined;
      if (!children) return;

      for (const [name, child] of Object.entries(children)) {
        const childPath = pathPrefix + '/' + name;
        if (child.deleted && (purgeAllDeleted || child.updatedAt < oneWeekAgo)) {
          // Outermost deleted: don't recurse into children (purge handles subtrees)
          deletedNodes.push({ path: childPath });
        } else if (!child.deleted) {
          // Live node: collect file or recurse into dir
          if (child.type === 'file' && child.fileId) {
            liveFiles.push({ fileId: child.fileId });
          }
          if (child.type === 'dir') {
            walkForDeleted(child, childPath);
          }
        }
        // Deleted but recent → skip (keep for potential restore)
      }
    };

    walkForDeleted(tree, '');

    // Collect old orphans
    for (const orphan of tree.orphans) {
      if (purgeAllDeleted || orphan.orphanedAt < oneWeekAgo) {
        staleOrphans.push({ fileId: orphan.fileId });
      }
    }

    const totalPurgeItems = deletedNodes.length + staleOrphans.length;
    let purgedNodes = 0;
    let purgedOrphans = 0;
    let progressCounter = 0;

    // --- Stage B: Purge deleted nodes ---
    if (deletedNodes.length > 0) {
      onProgress?.({ phase: 'purging-deleted', current: 0, total: totalPurgeItems });
    }

    for (const { path } of deletedNodes) {
      try {
        await purge(projectId, path);
        purgedNodes++;
      } catch (err) {
        console.debug('[compactProject] Failed to purge deleted node:', path, err);
      }
      progressCounter++;
      onProgress?.({ phase: 'purging-deleted', current: progressCounter, total: totalPurgeItems });
    }

    // --- Stage B cont: Purge orphans ---
    if (staleOrphans.length > 0 && deletedNodes.length === 0) {
      onProgress?.({ phase: 'purging-orphans', current: progressCounter, total: totalPurgeItems });
    }

    for (const { fileId } of staleOrphans) {
      try {
        await purgeOrphan(projectId, fileId);
        purgedOrphans++;
      } catch (err) {
        console.debug('[compactProject] Failed to purge orphan:', fileId, err);
      }
      progressCounter++;
      onProgress?.({
        phase: staleOrphans.length > 0 ? 'purging-orphans' : 'purging-deleted',
        current: progressCounter,
        total: totalPurgeItems,
      });
    }

    // --- Stage C: Revision prune + collapse ---
    let prunedRevisions = 0;
    let collapsedFiles = 0;

    if (liveFiles.length > 0) {
      onProgress?.({ phase: 'pruning-revisions', current: 0, total: liveFiles.length });
    }

    for (let i = 0; i < liveFiles.length; i++) {
      const { fileId } = liveFiles[i];

      try {
        const pruned = await pruneFileVersions(projectId, fileId, now);
        prunedRevisions += pruned.prunedCount;
        if (pruned.prunedCount > 0) collapsedFiles++;
      } catch (err) {
        console.debug('[compactProject] Failed to prune revisions for:', fileId, err);
      }

      onProgress?.({ phase: 'pruning-revisions', current: i + 1, total: liveFiles.length });
    }

    // --- Post-compact summary scan ---
    let treeNodes = 0;
    let fileCount = 0;
    let totalRevisions = 0;

    const freshTree = await loadTree(projectId);

    const walkCount = (node: VfsNode | VfsTree) => {
      const children = 'children' in node ? node.children : undefined;
      if (!children) return;
      for (const child of Object.values(children)) {
        treeNodes++;
        if (child.type === 'file') fileCount++;
        if (child.type === 'dir' && child.children) walkCount(child);
      }
    };
    walkCount(freshTree);

    // Count orphans as files too
    fileCount += freshTree.orphans.length;

    // Count historical revisions for live files
    for (const lf of liveFiles) {
      const file = await loadFile(lf.fileId);
      if (file && file.version > 1) {
        const minStored = file.minStoredVersion ?? 1;
        totalRevisions += file.version - minStored; // historical revisions (not counting current)
      }
    }

    onProgress?.({ phase: 'done', current: 0, total: 0 });

    return {
      purgedNodes,
      purgedOrphans,
      prunedRevisions,
      collapsedFiles,
      treeNodes,
      fileCount,
      totalRevisions,
    };
  }

  /**
   * Prune historical versions for a single file using tiered retention,
   * then renumber kept versions sequentially starting from 1.
   */
  async function pruneFileVersions(
    projectId: string,
    fileId: string,
    now: number
  ): Promise<{ prunedCount: number }> {
    const currentFile = await loadFile(fileId);
    if (!currentFile || currentFile.version <= 1) {
      return { prunedCount: 0 };
    }

    const minStored = currentFile.minStoredVersion ?? 1;

    // Load all historical versions
    const historicalVersions: VfsVersion[] = [];
    for (let v = minStored; v < currentFile.version; v++) {
      const ver = await loadVersion(fileId, v);
      if (ver) historicalVersions.push(ver);
    }

    if (historicalVersions.length === 0) {
      return { prunedCount: 0 };
    }

    // Apply retention policy
    const entries = historicalVersions.map(v => ({
      version: v.version,
      createdAt: v.createdAt,
    }));
    const keepSet = selectVersionsToKeep(entries, now);

    const keptVersions = historicalVersions.filter(v => keepSet.has(v.version));
    const prunedCount = historicalVersions.length - keptVersions.length;

    if (prunedCount === 0) {
      return { prunedCount: 0 };
    }

    // Sort kept versions by original version number (preserves chronological order)
    keptVersions.sort((a, b) => a.version - b.version);

    // Wipe all historical versions
    const adapter = storage.getAdapter();
    await adapter.deleteMany(Tables.VFS_VERSIONS, { parentId: fileId });

    // Re-save kept versions with sequential numbering (1, 2, 3, ...)
    for (let i = 0; i < keptVersions.length; i++) {
      const v = keptVersions[i];
      await saveVersion(fileId, i + 1, v.content, v.createdAt);
    }

    // Update vfs_files: version = keptCount + 1 (current content gets next number)
    const updatedFile: VfsFile = {
      content: currentFile.content,
      version: keptVersions.length + 1,
      createdAt: currentFile.createdAt,
      updatedAt: currentFile.updatedAt,
    };
    // minStoredVersion removed — versions are now contiguous from 1
    await saveFile(fileId, updatedFile, projectId);

    return { prunedCount };
  }

  // ==========================================================================
  // Grep source
  // ==========================================================================

  /**
   * Texts of the given file nodes in one `batchGet`, decrypted in parallel.
   * Null for a missing node, a directory, a binary file (never read) or a
   * record that is gone or fails to decrypt.
   */
  async function readTextNodes(nodes: readonly (VfsNode | null)[]): Promise<(string | null)[]> {
    const fileIds = nodes.map(node =>
      node?.type === 'file' && !node.isBinary ? node.fileId : undefined
    );
    const wanted = [...new Set(fileIds.filter((id): id is string => id !== undefined))];
    if (wanted.length === 0) return fileIds.map(() => null);

    const { rows } = await storage
      .getAdapter()
      .batchGet(Tables.VFS_FILES, wanted, ['id', 'encryptedData']);
    const texts = new Map<string, string>();
    await Promise.all(
      rows.map(async row => {
        if (!row.id || !row.encryptedData) return;
        try {
          const json = await encryptionService.decryptWithDecompression(row.encryptedData);
          texts.set(row.id, (JSON.parse(json) as VfsFile).content);
        } catch (error) {
          console.error('[vfsService] grep: failed to read file record', row.id, error);
        }
      })
    );
    return fileIds.map(id => (id === undefined ? null : (texts.get(id) ?? null)));
  }

  /**
   * A `GrepFileSource` over one tree snapshot, in the caller's path space
   * (`namespace` resolved inside). Only the snapshot is taken here, so the
   * caller holds the tree lock for this call alone and the scan reads file
   * records outside it. That's safe because a write replaces a record whole:
   * a concurrent write shows either the old content or the new, and a record
   * purged since the snapshot reads as gone.
   *
   * Lists the same entries as `readDir` (dotfiles included, deleted nodes
   * not). Binary files are known from the tree, so they are never read.
   */
  async function createGrepSource(projectId: string, namespace?: string): Promise<GrepFileSource> {
    const tree = await loadTree(projectId);
    const root: VfsNode = {
      type: 'dir',
      deleted: false,
      createdAt: 0,
      updatedAt: 0,
      children: tree.children,
    };

    function liveNodeAt(path: string): VfsNode | null {
      const resolved = resolveNamespacedPath(path, namespace);
      if (isRootPath(resolved)) return root;
      const { node } = navigateToNode(tree, resolved);
      return node && !node.deleted ? node : null;
    }

    function liveChild(dir: VfsNode | null, name: string): VfsNode | null {
      const child =
        dir?.type === 'dir' && dir.children ? getChildNode(dir.children, name) : undefined;
      return child && !child.deleted ? child : null;
    }

    function toGrepStat(node: VfsNode): GrepStat {
      if (node.type === 'dir') return { type: 'dir', mtime: node.updatedAt, size: 0 };
      const size = node.size ?? 0;
      return {
        type: 'file',
        mtime: node.updatedAt,
        // A binary node's size is its base64 length; this is the decoded size, give or take the padding.
        size: node.isBinary ? Math.floor(size / 4) * 3 : size,
        isBinary: node.isBinary || undefined,
      };
    }

    return {
      async stat(path: string): Promise<GrepStat | null> {
        const node = liveNodeAt(path);
        return node ? toGrepStat(node) : null;
      },

      async list(dir: string): Promise<GrepDirEntry[]> {
        const node = liveNodeAt(dir);
        if (node?.type !== 'dir') return [];
        const entries: GrepDirEntry[] = [];
        for (const [name, child] of Object.entries(node.children ?? {})) {
          if (!child.deleted) entries.push({ name, ...toGrepStat(child) });
        }
        return entries;
      },

      async readIgnoreInfo(dir: string): Promise<GrepIgnoreInfo> {
        const node = liveNodeAt(dir);
        const git = liveChild(node, '.git');
        const [gitignore, infoExclude] = await readTextNodes([
          liveChild(node, '.gitignore'),
          liveChild(liveChild(git, 'info'), 'exclude'),
        ]);
        return { gitignore, isRepoRoot: git !== null, infoExclude };
      },

      readTexts(paths: string[]): Promise<(string | null)[]> {
        return readTextNodes(paths.map(path => liveNodeAt(path)));
      },
    };
  }

  // ==========================================================================
  // Bulk migration read
  // ==========================================================================

  /**
   * Walk the in-memory tree and collect all file nodes with their paths.
   * Pure tree traversal — no I/O.
   */
  function collectFileNodes(
    children: Record<string, VfsNode>,
    dir: string,
    out: { path: string; fileId: string; isBinary: boolean; mime: string }[]
  ): void {
    for (const [name, node] of Object.entries(children)) {
      if (node.deleted) continue;
      const childPath = dir === '/' ? `/${name}` : `${dir}/${name}`;
      if (node.type === 'dir' && node.children) {
        collectFileNodes(node.children, childPath, out);
      } else if (node.type === 'file' && node.fileId) {
        out.push({
          path: childPath,
          fileId: node.fileId,
          isBinary: node.isBinary ?? false,
          mime: node.mime ?? 'text/plain',
        });
      }
    }
  }

  /**
   * Read all file data for a project in one optimized pass.
   *
   * Loads the tree once, batch-fetches all file and version records,
   * then decrypts in parallel via Promise.all. Used by the migration
   * path to avoid per-file tree lock / duplicate decrypt overhead.
   *
   * A file or version record that is missing or fails to decrypt lands in
   * `errors` instead of being dropped silently — the migration caller uses
   * that to keep the source records instead of clearing them.
   */
  async function readAllForMigration(projectId: string): Promise<MigrationReadResult> {
    const adapter = storage.getAdapter();
    const tree = await loadTree(projectId);
    const errors: string[] = [];

    const fileEntries: { path: string; fileId: string; isBinary: boolean; mime: string }[] = [];
    collectFileNodes(tree.children, '/', fileEntries);
    if (fileEntries.length === 0) return { files: [], errors };

    // Batch-fetch all file records in one SQL query
    const fileIds = fileEntries.map(e => e.fileId);
    const fileRows = await adapter.batchGet(Tables.VFS_FILES, fileIds);
    const fileRowMap = new Map(fileRows.rows.map(r => [r.id!, r.encryptedData!]));

    // Parallel decrypt all file records
    const decryptedFiles = await Promise.all(
      fileEntries.map(async entry => {
        const encrypted = fileRowMap.get(entry.fileId);
        if (!encrypted) {
          errors.push(`${entry.path}: file record missing`);
          return null;
        }
        try {
          const json = await encryptionService.decryptWithDecompression(encrypted);
          return JSON.parse(json) as VfsFile;
        } catch (err) {
          errors.push(
            `${entry.path}: failed to decrypt file record: ${err instanceof Error ? err.message : String(err)}`
          );
          return null;
        }
      })
    );

    // Collect ALL version IDs across all files
    const versionLookups: { entryIdx: number; version: number; id: string }[] = [];
    for (let i = 0; i < fileEntries.length; i++) {
      const file = decryptedFiles[i];
      if (!file) continue;
      const minVer = file.minStoredVersion ?? 1;
      for (let v = minVer; v < file.version; v++) {
        versionLookups.push({
          entryIdx: i,
          version: v,
          id: `${fileEntries[i].fileId}_v${v}`,
        });
      }
    }

    // Single batchGet for ALL version records + parallel decrypt
    let versionRowMap = new Map<string, string>();
    if (versionLookups.length > 0) {
      const versionRows = await adapter.batchGet(
        Tables.VFS_VERSIONS,
        versionLookups.map(v => v.id)
      );
      versionRowMap = new Map(versionRows.rows.map(r => [r.id!, r.encryptedData!]));
    }

    const decryptedVersions = await Promise.all(
      versionLookups.map(async vl => {
        const encrypted = versionRowMap.get(vl.id);
        // Missing version rows are normal (pruned history) — only an
        // undecryptable row is an error.
        if (!encrypted) return null;
        try {
          const json = await encryptionService.decryptWithDecompression(encrypted);
          const ver = JSON.parse(json) as VfsVersion;
          return { entryIdx: vl.entryIdx, ...ver };
        } catch (err) {
          errors.push(
            `${fileEntries[vl.entryIdx].path} (v${vl.version}): failed to decrypt version record: ${err instanceof Error ? err.message : String(err)}`
          );
          return null;
        }
      })
    );

    // Group versions by file, assemble result
    const versionsByEntry = new Map<
      number,
      { version: number; content: string; createdAt: number }[]
    >();
    for (const dv of decryptedVersions) {
      if (!dv) continue;
      let arr = versionsByEntry.get(dv.entryIdx);
      if (!arr) {
        arr = [];
        versionsByEntry.set(dv.entryIdx, arr);
      }
      arr.push({ version: dv.version, content: dv.content, createdAt: dv.createdAt });
    }

    const result: MigrationFileData[] = [];
    for (let i = 0; i < fileEntries.length; i++) {
      const file = decryptedFiles[i];
      if (!file) continue;
      const versions = versionsByEntry.get(i) ?? [];
      versions.sort((a, b) => a.version - b.version);
      result.push({
        path: fileEntries[i].path,
        content: file.content,
        isBinary: fileEntries[i].isBinary,
        mime: fileEntries[i].mime,
        versions,
      });
    }

    return { files: result, errors };
  }

  // ==========================================================================
  // Public service object
  // ==========================================================================

  return {
    createFile,
    readFile,
    updateFile,
    writeFile,
    readFileWithMeta,
    appendFile,
    deleteFile,
    deletePaths,
    mkdir,
    rmdir,
    readDir,
    rename,
    exists,
    isFile,
    isDirectory,
    restore,
    purge,
    clearVfs,
    hasVfs,
    stat,
    getFileMeta,
    getFileId,
    getVersion,
    readVersion,
    listVersions,
    dropOldVersions,
    listOrphans,
    restoreOrphan,
    purgeOrphan,
    strReplace,
    insert,
    compactProject,
    createGrepSource,
    readAllForMigration,
  };
}

export type VfsService = ReturnType<typeof createVfsService>;

/**
 * File data extracted during bulk migration read.
 * Contains the file's current content plus all historical versions.
 */
export interface MigrationFileData {
  path: string;
  content: string;
  isBinary: boolean;
  mime: string;
  versions: { version: number; content: string; createdAt: number }[];
}

/** Result of `readAllForMigration`: readable files + per-record read failures. */
export interface MigrationReadResult {
  files: MigrationFileData[];
  errors: string[];
}
