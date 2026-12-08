import * as esbuild from 'esbuild';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

const distDir = 'dist';
const bundleName = 'gremlin-tools.js';
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

// No externals: everything the tools import (their own code plus the slices of
// the main app's src/ they reuse) is merged into one tree-shaken file. SQLite
// comes from node:sqlite, so the output needs no node_modules and no native build.
const build = await esbuild.build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: join(distDir, bundleName),
  treeShaking: true,
  metafile: true,
  banner: { js: '#!/usr/bin/env node' },
});
chmodSync(join(distDir, bundleName), 0o755);

const distPackageJson = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  type: 'module',
  license: pkg.license,
  bin: { 'gremlin-tools': bundleName },
  engines: pkg.engines,
};
writeFileSync(join(distDir, 'package.json'), JSON.stringify(distPackageJson, null, 2) + '\n');
copyFileSync('README.md', join(distDir, 'README.md'));

const bundleBytes = build.metafile.outputs[join(distDir, bundleName)].bytes;
console.log('Build complete:');
console.log(`  dist/${bundleName}   - every tool, bundled (${Math.round(bundleBytes / 1024)} KB)`);
console.log('  dist/package.json      - no dependencies, just the bin entry');
console.log('  dist/README.md');
