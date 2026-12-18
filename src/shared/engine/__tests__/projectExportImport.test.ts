/**
 * Project bundles: what an export leaves out, what an import takes from a
 * bundle, and what survives the round trip through real storage.
 */

import { describe, it, expect } from 'vitest';
import type {
  ClientSideTool,
  Project,
  ToolOptionDefinition,
  VfsFile,
  VfsNode,
  VfsTree,
} from '../../protocol/types';
import type { ProjectExportEvent } from '../../protocol/protocol';
import {
  stripProjectForExport,
  validateBundle,
  buildTreeFromEntries,
  runProjectExport,
  runProjectImport,
} from '../projectBundle';
import type { BundleFileEntry } from '../../protocol/types/projectBundle';
import type { BackendDeps } from '../backendDeps';
import { ClientSideToolRegistry } from '../../services/tools/clientSideTools';
import { minionTool } from '../../services/tools/minionTool';
import { jsTool } from '../../services/tools/jsTool';
import { resolveEngine } from '../../services/tools/jsvm/jsEngine';
import { UnifiedStorage } from '../../services/storage/unifiedStorage';
import { Tables, type StorageAdapter } from '../../services/storage/StorageAdapter';
import type { EncryptionCore } from '../../services/encryption/encryptionCore';
import {
  createMockAdapter,
  createMockEncryptionService,
} from '../../services/storage/__tests__/testUtils';

describe('projectExport', () => {
  describe('stripProjectForExport', () => {
    it('should remove id, createdAt, and lastUsedAt', () => {
      const project = {
        id: 'proj_abc',
        name: 'Test Project',
        icon: '🤖',
        createdAt: new Date('2026-01-01'),
        lastUsedAt: new Date('2026-03-19'),
        systemPrompt: 'You are helpful.',
        preFillResponse: '',
        apiDefinitionId: null,
        modelId: null,
        webSearchEnabled: false,
        temperature: null,
        maxOutputTokens: 16384,
        enableReasoning: false,
        reasoningBudgetTokens: 10000,
      };

      const stripped = stripProjectForExport(project as any, new ClientSideToolRegistry());
      expect(stripped).not.toHaveProperty('id');
      expect(stripped).not.toHaveProperty('createdAt');
      expect(stripped).not.toHaveProperty('lastUsedAt');
      expect(stripped).toHaveProperty('name', 'Test Project');
      expect(stripped).toHaveProperty('systemPrompt', 'You are helpful.');
    });

    it('drops secret tool options and the remote VFS password, keeps everything else', () => {
      const project = makeProjectWithSecrets();

      const stripped = stripProjectForExport(project, makeRegistryWithSecrets());

      expect(stripped).not.toHaveProperty('remoteVfsPassword');
      expect(stripped).toHaveProperty('remoteVfsUrl', 'https://vfs.example.test');
      expect(stripped.toolOptions).toEqual({
        relay: { endpoint: 'https://relay.example.test', retries: 3 },
        memory: { useSystemPrompt: true },
        // Not in the registry: no definition marks anything secret
        retiredTool: { token: 'kept-as-is' },
      });
      // The live project is untouched
      expect(project.toolOptions?.relay.password).toBe('hunter2');
      expect(project.remoteVfsPassword).toBe('vfs-secret');
    });

    it('strips the shipped minion remotePassword through the real tool definition', () => {
      const registry = new ClientSideToolRegistry();
      registry.registerAll([minionTool]);
      const project = {
        ...makeProjectWithSecrets(),
        toolOptions: {
          minion: { remoteEndpoint: 'https://grass.example.test', remotePassword: 'hunter2' },
        },
      };

      const stripped = stripProjectForExport(project, registry);

      expect(stripped.toolOptions).toEqual({
        minion: { remoteEndpoint: 'https://grass.example.test' },
      });
    });

    it.each([[null], ['str'], [['x']]])(
      'keeps a malformed %j entry of a tool with secrets verbatim',
      malformed => {
        // Import doesn't validate toolOptions, so a hand-written bundle can carry these
        const project = {
          ...makeProjectWithSecrets(),
          toolOptions: { relay: malformed },
        } as unknown as Project;

        const stripped = stripProjectForExport(project, makeRegistryWithSecrets());

        expect(stripped.toolOptions).toEqual({ relay: malformed });
      }
    );

    it("leaves out the javascript engine's accepted record and keeps the engine", () => {
      const project = {
        ...makeProjectWithSecrets(),
        toolOptions: {
          javascript: {
            engine: 'v8-unsandboxed',
            engineAccepted: 'v8-unsandboxed|',
            loadLib: false,
          },
        },
      };

      const stripped = stripProjectForExport(project, makeJsRegistry());

      expect(stripped.toolOptions).toEqual({
        javascript: { engine: 'v8-unsandboxed', loadLib: false },
      });
    });

    it('leaves toolOptions absent when the project has none', () => {
      const { toolOptions: _omit, ...project } = makeProjectWithSecrets();

      const stripped = stripProjectForExport(project, makeRegistryWithSecrets());

      expect(stripped).not.toHaveProperty('toolOptions');
    });
  });

  describe('runProjectExport → runProjectImport', () => {
    /** Real storage over the in-memory adapter, with the relay and javascript tools. */
    function makeBundleWorld() {
      const encryption = createMockEncryptionService() as unknown as EncryptionCore;
      const storage = new UnifiedStorage(
        createMockAdapter() as unknown as StorageAdapter,
        encryption
      );
      const toolRegistry = makeRegistryWithSecrets();
      toolRegistry.registerAll([jsTool]);
      const deps = { storage, encryption, toolRegistry } as unknown as BackendDeps;
      return { storage, encryption, deps };
    }
    /** A VFS tree and its file records, stored the way the VFS service stores them. */
    async function seedVfs(
      { storage, encryption }: ReturnType<typeof makeBundleWorld>,
      projectId: string,
      children: Record<string, VfsNode>,
      contentByFileId: Record<string, string>
    ) {
      const adapter = storage.getAdapter();
      const stamp = { timestamp: '2026-01-01T00:00:00.000Z', parentId: projectId };
      const tree: VfsTree = { children, orphans: [] };
      const sealed = (record: unknown) =>
        encryption.encryptWithCompression(JSON.stringify(record), true);
      await adapter.save(Tables.VFS_META, `vfs_meta_${projectId}`, await sealed(tree), stamp);
      for (const [fileId, content] of Object.entries(contentByFileId)) {
        const file: VfsFile = { content, version: 1, createdAt: 1000, updatedAt: 1000 };
        await adapter.save(Tables.VFS_FILES, fileId, await sealed(file), stamp);
      }
    }
    const exportBundle = async (deps: BackendDeps, projectId: string) => {
      const events: ProjectExportEvent[] = [];
      for await (const event of runProjectExport(deps, projectId)) events.push(event);
      return events;
    };
    const byPath = (entries: BundleFileEntry[]) =>
      [...entries].sort((x, y) => (x.path < y.path ? -1 : 1));

    it('round-trips a project and its live files, minus ids, pins, secrets and accepted records; a re-export matches but for the name', async () => {
      const world = makeBundleWorld();
      const { storage, deps } = world;
      await storage.saveProject({
        ...makeProjectWithSecrets(),
        // A bundle carries no chats, so it carries no pins either
        pinnedChatIds: ['chat_a'],
        toolOptions: {
          ...makeProjectWithSecrets().toolOptions,
          javascript: { engine: 'v8-unsandboxed', engineAccepted: 'v8-unsandboxed|' },
        },
      });
      const PNG_BASE64 = 'iVBORw0KGgo=';
      await seedVfs(
        world,
        'proj_src',
        {
          'readme.md': fileNode('vf_readme', { mime: 'text/plain' }),
          src: dirNode({
            'app.ts': fileNode('vf_app'),
            lib: dirNode({ 'util.ts': fileNode('vf_util') }),
          }),
          assets: dirNode({
            'logo.png': fileNode('vf_logo', { isBinary: true, mime: 'image/png' }),
          }),
          logs: dirNode({ archive: dirNode({}) }),
          'old.txt': fileNode('vf_old', { deleted: true }),
          // Every child deleted: the directory itself survives, empty
          tmp: dirNode({ 'scratch.txt': fileNode('vf_scratch', { deleted: true }) }),
          trash: dirNode({ 'kept.txt': fileNode('vf_trash') }, { deleted: true }),
          // Its record is gone: skipped, though counted while loading
          'lost.txt': fileNode('vf_lost'),
        },
        {
          vf_readme: '# Hi',
          vf_app: 'export {};',
          vf_util: 'export const two = 2;',
          vf_logo: PNG_BASE64,
          vf_old: 'deleted at the root',
          vf_scratch: 'deleted in tmp',
          vf_trash: 'inside a deleted directory',
        }
      );

      const events = await exportBundle(deps, 'proj_src');
      const done = events.at(-1);
      if (done?.type !== 'done') throw new Error('export ended without a done event');
      expect(events.slice(0, -1)).toEqual(
        [0, 1, 2, 3, 4, 5].map(loaded => ({ type: 'progress', loaded, total: 5 }))
      );
      expect(done).toMatchObject({ fileCount: 4, dirCount: 2, projectName: 'Secretive' });
      for (const secret of ['hunter2', 'vfs-secret', 'engineAccepted', 'chat_a']) {
        expect.soft(done.bundleJson, `bundle leaks ${secret}`).not.toContain(secret);
      }
      const bundle = validateBundle(JSON.parse(done.bundleJson));
      expect(bundle.project).toEqual({
        name: 'Secretive',
        systemPrompt: '',
        preFillResponse: '',
        apiDefinitionId: null,
        modelId: null,
        webSearchEnabled: false,
        temperature: null,
        maxOutputTokens: 16384,
        enableReasoning: false,
        reasoningBudgetTokens: 10000,
        remoteVfsUrl: 'https://vfs.example.test',
        enabledTools: ['relay', 'memory'],
        toolOptions: {
          relay: { endpoint: 'https://relay.example.test', retries: 3 },
          memory: { useSystemPrompt: true },
          retiredTool: { token: 'kept-as-is' },
          javascript: { engine: 'v8-unsandboxed' },
        },
      });
      expect(byPath(bundle.files)).toEqual([
        { path: '/assets/logo.png', content: PNG_BASE64, isBinary: true, mime: 'image/png' },
        { path: '/logs/archive', type: 'directory' },
        { path: '/readme.md', content: '# Hi', mime: 'text/plain' },
        { path: '/src/app.ts', content: 'export {};' },
        { path: '/src/lib/util.ts', content: 'export const two = 2;' },
        { path: '/tmp', type: 'directory' },
      ]);

      const { projectId, projectName } = await runProjectImport(deps, done.bundleJson);

      expect(projectName).toBe('Secretive (Imported)');
      expect(await storage.getProject(projectId)).toEqual({
        ...bundle.project,
        id: projectId,
        name: projectName,
        createdAt: expect.any(Date),
        lastUsedAt: expect.any(Date),
      });
      // Exporting the import reads its tree and file records back
      const reexported = (await exportBundle(deps, projectId)).at(-1);
      if (reexported?.type !== 'done') throw new Error('re-export ended without a done event');
      expect(reexported).toMatchObject({ fileCount: 4, dirCount: 2, projectName });
      const again = validateBundle(JSON.parse(reexported.bundleJson));
      expect(again.project).toEqual({ ...bundle.project, name: projectName });
      expect(byPath(again.files)).toEqual(byPath(bundle.files));
    });

    it('imports a hand-written bundle on its own terms: pins and accepted records dropped, the rest kept verbatim', async () => {
      const { storage, deps } = makeBundleWorld();
      const CASES: Array<{
        label: string;
        project: Record<string, unknown>;
        saved: (project: Project) => void;
      }> = [
        {
          label: 'only a name: the defaults fill in',
          project: { name: 'Bare' },
          saved: project =>
            expect.soft(project, 'defaults').toMatchObject({
              name: 'Bare (Imported)',
              systemPrompt: '',
              preFillResponse: '',
              apiDefinitionId: null,
              modelId: null,
              webSearchEnabled: false,
              temperature: null,
              maxOutputTokens: 16384,
              enableReasoning: false,
              reasoningBudgetTokens: 10000,
            }),
        },
        {
          label: 'pins',
          project: { name: 'Pinned', pinnedChatIds: ['chat_a'] },
          saved: project => expect.soft(project, 'pins').not.toHaveProperty('pinnedChatIds'),
        },
        {
          label: 'secrets an older export carried',
          project: {
            name: 'Legacy',
            remoteVfsPassword: 'vfs-secret',
            toolOptions: { relay: { password: 'hunter2' } },
          },
          saved: project =>
            expect.soft(project, 'legacy secrets').toMatchObject({
              remoteVfsPassword: 'vfs-secret',
              toolOptions: { relay: { password: 'hunter2' } },
            }),
        },
        {
          label: 'an accepted record',
          project: {
            name: 'Shared',
            toolOptions: {
              javascript: { engine: 'v8-unsandboxed', engineAccepted: 'v8-unsandboxed|' },
              // No definition says what this is, so it stays
              retiredTool: { engineAccepted: 'kept-as-is' },
            },
          },
          saved: project => {
            expect.soft(project.toolOptions, 'accepted record').toEqual({
              javascript: { engine: 'v8-unsandboxed' },
              retiredTool: { engineAccepted: 'kept-as-is' },
            });
            // No record: the server refuses to run until the importer accepts the layers
            expect.soft(resolveEngine(project.toolOptions?.javascript)).toEqual({
              mode: 'v8-unsandboxed',
              record: null,
              runsQuickJs: false,
            });
          },
        },
        ...[null, 'str', ['x']].map(malformed => ({
          label: `malformed toolOptions ${JSON.stringify(malformed)}`,
          project: { name: 'Odd', toolOptions: malformed },
          saved: (project: Project) =>
            expect.soft(project.toolOptions, JSON.stringify(malformed)).toEqual(malformed),
        })),
      ];

      let lastImportedId = '';
      for (const { label, project, saved } of CASES) {
        const { projectId } = await runProjectImport(
          deps,
          JSON.stringify({ version: 1, project, files: [] })
        );
        const stored = await storage.getProject(projectId);
        if (!stored) throw new Error(`${label}: nothing saved`);
        saved(stored);
        expect
          .soft(await storage.getAdapter().get(Tables.VFS_META, `vfs_meta_${projectId}`), label)
          .toBeNull();
        lastImportedId = projectId;
      }
      // No files in, no VFS written, none exported back
      expect((await exportBundle(deps, lastImportedId)).at(-1)).toMatchObject({
        type: 'done',
        bundleJson: expect.stringContaining('"files": []'),
        fileCount: 0,
        dirCount: 0,
      });
    });

    it('refuses every bundle validateBundle refuses, with its reason, and saves nothing', async () => {
      const { storage, deps } = makeBundleWorld();
      const valid = {
        version: 1,
        exportedAt: '2026-03-19T00:00:00Z',
        project: { name: 'Test' },
        files: [],
      };
      expect(() => validateBundle(valid)).not.toThrow();
      const INVALID: Array<[label: string, bundle: unknown, reason: string]> = [
        ['a string', 'string', 'expected a JSON object'],
        ['null', null, 'expected a JSON object'],
        ['version 2', { ...valid, version: 2 }, 'Unsupported bundle version: 2'],
        ['no version', { ...valid, version: undefined }, 'Unsupported bundle version: missing'],
        ['no project', { ...valid, project: undefined }, 'missing "project" object'],
        ['an empty name', { ...valid, project: { name: '' } }, 'non-empty string'],
        ['a blank name', { ...valid, project: { name: '  ' } }, 'non-empty string'],
        ['files not an array', { ...valid, files: 'not-array' }, '"files" must be an array'],
      ];
      const importOutcome = (json: string) =>
        runProjectImport(deps, json).then(
          () => 'imported',
          (err: { code?: string; message?: string }) => ({ code: err.code, message: err.message })
        );

      for (const [label, bundle, reason] of INVALID) {
        expect.soft(() => validateBundle(bundle), label).toThrow(reason);
        expect
          .soft(await importOutcome(JSON.stringify(bundle)), label)
          .toEqual({ code: 'INVALID_PARAMS', message: expect.stringContaining(reason) });
      }
      expect(await importOutcome('{ not json')).toEqual({
        code: 'INVALID_PARAMS',
        message: 'Invalid JSON file',
      });
      expect(await storage.getProjects()).toEqual([]);
    });
  });
});

function fileNode(fileId: string, fields: Partial<VfsNode> = {}): VfsNode {
  return { type: 'file', fileId, deleted: false, createdAt: 1000, updatedAt: 1000, ...fields };
}

function dirNode(children: Record<string, VfsNode>, fields: Partial<VfsNode> = {}): VfsNode {
  return { type: 'dir', deleted: false, createdAt: 1000, updatedAt: 1000, children, ...fields };
}

/** The shipped javascript tool, whose engine select keeps an accepted record. */
function makeJsRegistry(): ClientSideToolRegistry {
  const registry = new ClientSideToolRegistry();
  registry.registerAll([jsTool]);
  return registry;
}

/** A tool with one secret text option, plus a non-secret tool to show it's left alone. */
function makeRegistryWithSecrets(): ClientSideToolRegistry {
  const registry = new ClientSideToolRegistry();
  const stubTool = (name: string, optionDefinitions: ToolOptionDefinition[]): ClientSideTool => ({
    name,
    description: name,
    inputSchema: { type: 'object', properties: {}, required: [] },
    optionDefinitions,
    execute: async () => ({ content: '' }),
  });
  registry.registerAll([
    stubTool('relay', [
      { type: 'text', id: 'endpoint', label: 'Endpoint', default: '' },
      { type: 'text', id: 'password', label: 'Password', default: '', secret: true },
      { type: 'number', id: 'retries', label: 'Retries', default: 1 },
    ]),
    stubTool('memory', [{ type: 'boolean', id: 'useSystemPrompt', label: 'SP', default: false }]),
  ]);
  return registry;
}

function makeProjectWithSecrets(): Project {
  return {
    id: 'proj_src',
    name: 'Secretive',
    createdAt: new Date('2026-01-01'),
    lastUsedAt: new Date('2026-03-19'),
    systemPrompt: '',
    preFillResponse: '',
    apiDefinitionId: null,
    modelId: null,
    webSearchEnabled: false,
    temperature: null,
    maxOutputTokens: 16384,
    enableReasoning: false,
    reasoningBudgetTokens: 10000,
    remoteVfsUrl: 'https://vfs.example.test',
    remoteVfsPassword: 'vfs-secret',
    enabledTools: ['relay', 'memory'],
    toolOptions: {
      relay: { endpoint: 'https://relay.example.test', password: 'hunter2', retries: 3 },
      memory: { useSystemPrompt: true },
      retiredTool: { token: 'kept-as-is' },
    },
  };
}

describe('projectImport', () => {
  describe('buildTreeFromEntries', () => {
    it('stores names that shadow Object.prototype members as own entries', () => {
      const { tree, fileEntries } = buildTreeFromEntries([
        { path: '/__proto__/a.txt', content: 'a' },
        { path: '/constructor', content: 'c' },
        { path: '/toString', type: 'directory' },
      ]);

      expect(Object.getPrototypeOf(tree.children)).toBe(Object.prototype);
      expect(Object.keys(tree.children).sort()).toEqual(['__proto__', 'constructor', 'toString']);
      expect(tree.children['__proto__'].children!['a.txt'].type).toBe('file');
      expect(tree.children['constructor'].type).toBe('file');
      expect(tree.children['toString'].type).toBe('dir');
      expect(fileEntries).toHaveLength(2);

      const roundTrip = JSON.parse(JSON.stringify(tree)) as typeof tree;
      expect(Object.keys(roundTrip.children).sort()).toEqual([
        '__proto__',
        'constructor',
        'toString',
      ]);
    });
  });
});
