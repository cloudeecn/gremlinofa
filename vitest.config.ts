import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PWA_STUB = path.resolve(ROOT, 'src/test/pwaRegisterStub.ts');

const TEST_FILE_RE = /\.test\.(?:[cm]?[jt]s|[jt]sx)$/;
const NODE_ENV_DIRECTIVE_RE = /@vitest-environment\s+node\b/;
const JSDOM_ENV_DIRECTIVE_RE = /@vitest-environment\s+jsdom\b/;

// Non-TSX frontend files that require DOM globals (DOMPurify, canvas, clipboard, location, etc.).
const JSDOM_TS_FILES = new Set([
  'src/frontend/lib/__tests__/attachmentProcessor.test.ts',
  'src/frontend/lib/__tests__/clipboard.test.ts',
  'src/frontend/lib/__tests__/download.test.ts',
  'src/frontend/lib/__tests__/markdownRenderer.test.ts',
  'src/frontend/lib/__tests__/wsProbe.test.ts',
]);

function walkTestFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'chatbot') continue;
      walkTestFiles(full, out);
    } else if (TEST_FILE_RE.test(entry.name)) {
      out.push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  }
  return out;
}

const headerBuf = Buffer.allocUnsafe(512);

function readFileHeader(absPath: string): string {
  const fd = fs.openSync(absPath, 'r');
  try {
    const bytesRead = fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    return headerBuf.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function needsJsdom(relPath: string, header: string): boolean {
  if (NODE_ENV_DIRECTIVE_RE.test(header)) return false;
  if (JSDOM_ENV_DIRECTIVE_RE.test(header)) return true;
  if (relPath.endsWith('.tsx') || relPath.endsWith('.jsx')) return true;
  if (relPath.startsWith('src/frontend/hooks/') || relPath.startsWith('src/frontend/contexts/')) {
    return true;
  }
  return JSDOM_TS_FILES.has(relPath);
}

function classifyTestFiles(): { node: string[]; jsdom: string[] } {
  const files = [
    ...walkTestFiles(path.join(ROOT, 'src')),
    ...walkTestFiles(path.join(ROOT, 'scripts')),
  ];
  const node: string[] = [];
  const jsdom: string[] = [];

  for (const relPath of files) {
    const absPath = path.join(ROOT, relPath);
    const header = readFileHeader(absPath);
    if (needsJsdom(relPath, header)) {
      jsdom.push(relPath);
    } else {
      node.push(relPath);
    }
  }

  return { node, jsdom };
}

const classified = classifyTestFiles();

// Vitest queues projects by name, so every jsdom file would go before any node
// file and the slowest files (the V8 engine tests, several seconds each) would
// start last. Queue the node project first; within a project the base order
// (slowest first by the last run) stays. Projects stay contiguous because a
// shared worker is only kept when the next queued file is of its project.
class NodeProjectFirstSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    return [
      ...sorted.filter(spec => spec.project.name === 'node'),
      ...sorted.filter(spec => spec.project.name !== 'node'),
    ];
  }
}

// Cap worker threads at 6 on hybrid/high-core CPUs: each worker loads jsdom +
// React/RTL or Node SDKs once, so 6 workers maximizes P-core turbo + L3 cache
// hit rate while avoiding duplicate module evaluation and thermal throttling.
const maxWorkers = Math.min(6, Math.max(1, os.availableParallelism() - 1));

const sharedViteConfig = {
  oxc: {
    jsx: { runtime: 'automatic' as const },
    target: 'esnext',
  },
  resolve: {
    extensions: ['.ts', '.tsx', '.js', '.mjs', '.jsx', '.json'],
    alias: {
      'virtual:pwa-register/react': PWA_STUB,
      '@shared': path.resolve(ROOT, 'src/shared'),
      '@frontend': path.resolve(ROOT, 'src/frontend'),
      '@worker': path.resolve(ROOT, 'src/worker'),
      '@server': path.resolve(ROOT, 'src/server'),
    },
  },
};

export default defineConfig({
  ...sharedViteConfig,
  test: {
    pool: 'threads',
    maxWorkers,
    sequence: { sequencer: NodeProjectFirstSequencer },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'src/test/', '**/*.config.*', '**/dist/**'],
    },
    projects: [
      {
        ...sharedViteConfig,
        test: {
          name: 'jsdom',
          globals: true,
          environment: 'jsdom',
          isolate: false,
          setupFiles: ['./src/test/setup.jsdom.ts'],
          include: classified.jsdom,
        },
      },
      {
        ...sharedViteConfig,
        test: {
          name: 'node',
          globals: true,
          environment: 'node',
          isolate: false,
          setupFiles: ['./src/test/setup.node.ts'],
          include: classified.node,
        },
      },
    ],
  },
});
