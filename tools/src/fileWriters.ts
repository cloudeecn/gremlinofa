/**
 * Writes exported files to disk, either as plain files or in the vfsEngine
 * layout (live file + `.{name}.ver/` history), with mtimes taken from the
 * source instead of the clock.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileHistory } from '../../src/server/vfsEngine';
import type { VfsExportDir, VfsExportEntry } from './vfsSource';

export interface FileWriter {
  write(entry: VfsExportEntry): Promise<void>;
  /** Call once after the last entry: directory times can only be set when nothing more lands in them. */
  finish(): Promise<void>;
}

export function createFileWriter(rootDir: string, keepVersions: boolean): FileWriter {
  const directories: VfsExportDir[] = [];

  return {
    async write(entry) {
      const target = path.join(rootDir, ...entry.path.split('/'));
      if (entry.kind === 'dir') {
        await fs.mkdir(target, { recursive: true });
        directories.push(entry);
        return;
      }
      await writeFileHistory(target, {
        content: entry.content,
        version: keepVersions ? entry.version : 0,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        versions: keepVersions ? entry.versions : [],
      });
    },

    async finish() {
      // Setting a directory's times leaves its parent's alone, so order is free.
      for (const directory of directories) {
        const updatedAt = new Date(directory.updatedAt);
        await fs.utimes(path.join(rootDir, ...directory.path.split('/')), updatedAt, updatedAt);
      }
    },
  };
}
