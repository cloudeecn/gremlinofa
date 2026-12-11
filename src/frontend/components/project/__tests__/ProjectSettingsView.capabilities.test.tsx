import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ProjectSettingsView from '../ProjectSettingsView';
import type { APIDefinition, Project, ToolOptions } from '../../../../shared/protocol/types';
import {
  jsEngineCapability,
  type JsEngineSupportMap,
} from '../../../../shared/protocol/jsEngineSupport';
import { serverModeOnlySupport } from '../../../../shared/services/tools/jsvm/jsEngine';

const mockNavigate = vi.fn();
const mockUpdateProject = vi.fn(async (_updates: unknown) => true);

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../../../hooks/useApp', () => ({
  useApiDefinitions: () =>
    [{ id: 'api-1', name: 'Anthropic', apiType: 'anthropic', apiKey: 'k' }] as APIDefinition[],
  useModels: () => new Map(),
}));

vi.mock('../../../hooks/useAlert', () => ({
  useAlert: () => ({ showAlert: vi.fn(), showDestructiveConfirm: vi.fn() }),
}));

vi.mock('../../../hooks/useDraftPersistence', () => ({
  useDraftPersistence: vi.fn(),
  clearDraft: vi.fn(),
}));

vi.mock('../ModelSelector', () => ({ default: () => null }));

const { getJsEngineSupport, ENGINE_OPTION } = vi.hoisted(() => ({
  getJsEngineSupport: vi.fn(),
  ENGINE_OPTION: {
    type: 'select',
    id: 'engine',
    label: 'Engine',
    default: 'quickjs',
    choices: [
      { value: 'quickjs', label: 'QuickJS' },
      {
        value: 'v8-jail',
        label: 'V8, sandboxed',
        capability: 'jsEngine:v8-jail',
        notice: { tone: 'warning', title: 'Jail notice', body: 'Denylist caveat.\nSecond line.' },
      },
      {
        value: 'v8-isolate',
        label: 'V8, isolate only',
        capability: 'jsEngine:v8-isolate',
        notice: { tone: 'caution', title: 'Isolate notice', body: 'One wall.' },
      },
      {
        value: 'v8-unsandboxed',
        label: 'V8, no sandbox',
        capability: 'jsEngine:v8-unsandboxed',
        notice: { tone: 'danger', title: 'No sandbox', body: 'YOLO mode.' },
      },
    ],
  },
}));

vi.mock('../../../client', () => ({
  gremlinClient: {
    getJsEngineSupport,
    listTools: vi.fn().mockResolvedValue([
      {
        name: 'javascript',
        displayName: 'JavaScript Execution',
        optionDefinitions: [
          ENGINE_OPTION,
          { type: 'boolean', id: 'loadLib', label: 'Load /lib Scripts', default: true },
        ],
      },
    ]),
  },
}));

const project: Project = {
  id: 'project-1',
  name: 'Engines',
  icon: '🧪',
  apiDefinitionId: 'api-1',
  modelId: 'claude-3-opus',
  systemPrompt: '',
  preFillResponse: '',
  enableReasoning: false,
  reasoningBudgetTokens: 2048,
  webSearchEnabled: false,
  sendMessageMetadata: false,
  metadataTimestampMode: 'disabled',
  enabledTools: [],
  temperature: null,
  maxOutputTokens: 2048,
  createdAt: new Date(),
  lastUsedAt: new Date(),
};

vi.mock('../../../hooks/useProject', () => ({
  useProject: () => ({
    project,
    updateProject: mockUpdateProject,
    deleteProject: vi.fn(),
  }),
}));

const SUPPORT: JsEngineSupportMap = {
  'v8-jail': {
    supported: true,
    notes: ['Landlock ABI 4: no signal scope.'],
    layers: [
      { id: 'isolate', on: true },
      {
        id: 'namespaces',
        on: false,
        reason: 'unshare: Operation not permitted.',
        fix: ['Allow user namespaces in the container.'],
      },
      { id: 'landlock-fs', on: true },
      { id: 'seccomp', on: true },
      {
        id: 'cgroup',
        on: false,
        reason: 'No delegated cgroup.',
        fix: ['Add Delegate=memory pids cpu to the unit.'],
      },
    ],
  },
  'v8-isolate': {
    supported: false,
    reason: "isolated-vm didn't load: NODE_MODULE_VERSION 127.",
    fix: ['Run npm rebuild isolated-vm in the server dir.'],
    layers: [],
  },
  'v8-unsandboxed': { supported: true, layers: [] },
};

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function renderSettings(toolOptions: ToolOptions | undefined, enabled = true) {
  project.enabledTools = enabled ? ['javascript'] : [];
  project.toolOptions = toolOptions ? { javascript: toolOptions } : undefined;
  render(
    <MemoryRouter>
      <ProjectSettingsView projectId="project-1" />
    </MemoryRouter>
  );
  await act(async () => {});
}

const choice = (label: string) => screen.getByRole('button', { name: label });

async function pick(label: string) {
  await act(async () => {
    fireEvent.click(choice(label));
  });
}

async function savedJsOptions(): Promise<ToolOptions | undefined> {
  await act(async () => {
    fireEvent.click(screen.getByText('Save'));
  });
  const patch = mockUpdateProject.mock.calls.at(-1)?.[0] as {
    toolOptions?: Record<string, ToolOptions>;
  };
  return patch.toolOptions?.javascript;
}

const reviewBox = (state: string) =>
  document.querySelector<HTMLElement>(`[data-review-state="${state}"]`);

const saveButton = () => screen.getByText('Save').closest('button')!;

describe('ProjectSettingsView select capabilities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getJsEngineSupport.mockResolvedValue(SUPPORT);
  });

  afterEach(() => {
    project.enabledTools = [];
    project.toolOptions = undefined;
  });

  it('fetches support once, and only while a select with capabilities shows', async () => {
    await renderSettings(undefined, false);
    expect(getJsEngineSupport).not.toHaveBeenCalled();

    const toggle = () => document.getElementById('tool-javascript') as HTMLInputElement;
    await act(async () => {
      fireEvent.click(toggle());
    });
    expect(getJsEngineSupport).toHaveBeenCalledTimes(1);
    expect(getJsEngineSupport).toHaveBeenCalledWith(false);

    await act(async () => {
      fireEvent.click(toggle());
    });
    await act(async () => {
      fireEvent.click(toggle());
    });
    expect(getJsEngineSupport).toHaveBeenCalledTimes(1);
  });

  it('picking a supported choice records the layers that are on and shows them', async () => {
    await renderSettings({ engine: 'quickjs', loadLib: true });
    expect(screen.queryByText('Jail notice')).not.toBeInTheDocument();

    await pick('V8, sandboxed');

    expect(choice('V8, sandboxed')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Jail notice')).toBeInTheDocument();
    const namespaces = screen.getByText('Namespaces').closest('li')!;
    expect(namespaces).toHaveTextContent('off');
    expect(namespaces).toHaveTextContent('unshare: Operation not permitted.');
    expect(namespaces).toHaveTextContent('Allow user namespaces in the container.');
    expect(screen.getByText('Seccomp').closest('li')).toHaveTextContent('on');
    expect(screen.getByText('Landlock ABI 4: no signal scope.')).toBeInTheDocument();
    // Accepted on pick, so there's nothing to review.
    expect(document.querySelector('[data-review-state]')).toBeNull();

    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate,landlock-fs,seccomp',
      loadLib: true,
    });
  });

  it('picking an unsupported choice records it as unsupported and says why above the notice', async () => {
    await renderSettings({ engine: 'quickjs' });

    await pick('V8, isolate only');

    const unsupported = screen.getByText('Unsupported here').closest('div.rounded-md')!;
    expect(unsupported).toHaveClass('bg-gray-100');
    expect(unsupported).toHaveTextContent("isolated-vm didn't load: NODE_MODULE_VERSION 127.");
    expect(unsupported).toHaveTextContent('Run npm rebuild isolated-vm in the server dir.');
    const notice = screen.getByText('Isolate notice');
    expect(
      unsupported.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(reviewBox('unsupported-record')).toHaveTextContent(
      'Code runs on QuickJS. Once the engine can run here, Re-check, then accept its layers to switch to it.'
    );
    expect(within(reviewBox('unsupported-record')!).queryByRole('button')).toBeNull();

    expect(await savedJsOptions()).toEqual({
      engine: 'v8-isolate',
      engineAccepted: 'v8-isolate|unsupported',
    });
  });

  it('shows why each filesystem layer is off when the jail is unsupported without one', async () => {
    getJsEngineSupport.mockResolvedValue({
      ...SUPPORT,
      'v8-jail': {
        supported: false,
        reason: 'No filesystem layer: no user namespaces, no Landlock, and no separate UID.',
        fix: ['Install util-linux.', 'Or pick another engine.'],
        notes: ['No Landlock (EOPNOTSUPP).'],
        layers: [
          { id: 'isolate', on: true },
          { id: 'namespaces', on: false, reason: "unshare isn't installed." },
          { id: 'landlock-fs', on: false, reason: 'Landlock is off at boot.' },
          { id: 'seccomp', on: true },
        ],
      },
    });
    await renderSettings({ engine: 'quickjs' });

    await pick('V8, sandboxed');

    const unsupported = screen.getByText('Unsupported here').closest('div.rounded-md')!;
    expect(unsupported).toHaveTextContent('No filesystem layer: no user namespaces');
    expect(unsupported).toHaveTextContent('Or pick another engine.');
    const box = document.querySelector<HTMLElement>('[data-tone="warning"]')!;
    expect(within(box).getByText('Jail notice')).toBeInTheDocument();
    expect(within(box).getByText('Landlock files').closest('li')).toHaveTextContent(
      'Landlock is off at boot.'
    );
    expect(within(box).getByText('No Landlock (EOPNOTSUPP).')).toBeInTheDocument();
    // One Re-check, in the Unsupported box
    expect(within(box).queryByRole('button', { name: 'Re-check' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Re-check' })).toHaveLength(1);

    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|unsupported',
    });
  });

  it('Re-check probes again and leaves the record alone', async () => {
    await renderSettings({ engine: 'v8-isolate', engineAccepted: 'v8-isolate|unsupported' });
    const recheck = deferred<JsEngineSupportMap>();
    getJsEngineSupport.mockReturnValueOnce(recheck.promise);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    });
    expect(getJsEngineSupport).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();

    await act(async () => {
      recheck.resolve({
        ...SUPPORT,
        'v8-isolate': { supported: true, layers: [{ id: 'isolate', on: true }] },
      });
    });

    expect(screen.queryByText('Unsupported here')).not.toBeInTheDocument();
    const review = reviewBox('unsupported-record')!;
    expect(review).toHaveTextContent('Accepted as unsupported; supported now');
    expect(within(review).getByRole('button', { name: 'Accept current layers' })).toBeEnabled();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-isolate',
      engineAccepted: 'v8-isolate|unsupported',
    });
  });

  it('shows a dropped layer in red with its reason and fix, and Accept rewrites the record', async () => {
    await renderSettings({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|cgroup,isolate,landlock-fs,seccomp',
    });

    const review = reviewBox('dropped')!;
    expect(review).toHaveTextContent('Sandbox weaker than accepted');
    expect(review).toHaveTextContent('Accepted: V8 isolate, Landlock files, Seccomp, Cgroup');
    const missing = within(review).getByText('✗ Cgroup').closest('li')!;
    expect(missing).toHaveClass('text-red-700');
    expect(missing).toHaveTextContent('No delegated cgroup.');
    expect(missing).toHaveTextContent('Add Delegate=memory pids cpu to the unit.');

    // Disabled while a re-check runs, so the record comes from the answer on screen.
    const recheck = deferred<JsEngineSupportMap>();
    getJsEngineSupport.mockReturnValueOnce(recheck.promise);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Re-check' }));
    });
    expect(within(review).getByRole('button', { name: 'Accept current layers' })).toBeDisabled();
    await act(async () => {
      recheck.resolve(SUPPORT);
    });

    await act(async () => {
      fireEvent.click(within(review).getByRole('button', { name: 'Accept current layers' }));
    });
    expect(reviewBox('dropped')).toBeNull();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate,landlock-fs,seccomp',
    });
  });

  it('asks to accept an engine set without a record, as an import leaves it', async () => {
    await renderSettings({ engine: 'v8-unsandboxed' });

    const review = reviewBox('no-record')!;
    expect(review).toHaveTextContent('Sandbox layers never accepted');
    expect(screen.getByText('No sandbox')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(review).getByRole('button', { name: 'Accept current layers' }));
    });

    expect(reviewBox('no-record')).toBeNull();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-unsandboxed',
      engineAccepted: 'v8-unsandboxed|',
    });
  });

  it("shows the worker's server-mode-only answer and accepts it as running QuickJS", async () => {
    getJsEngineSupport.mockResolvedValue(serverModeOnlySupport());
    await renderSettings({ engine: 'v8-jail', engineAccepted: 'v8-jail|isolate,seccomp' });

    const unsupported = screen.getByText('Unsupported here').closest('div.rounded-md')!;
    expect(unsupported).toHaveTextContent(
      'Runs only in server mode, since the browser has no Node to host it.'
    );
    expect(unsupported).toHaveTextContent('Run the GremlinOFA server.');
    const review = reviewBox('mode-unavailable')!;
    expect(review).toHaveTextContent('Accepted: V8 isolate, Seccomp');

    await act(async () => {
      fireEvent.click(
        within(review).getByRole('button', { name: 'Accept as unsupported (runs QuickJS)' })
      );
    });
    expect(reviewBox('unsupported-record')).toHaveTextContent('Accepted as unsupported');
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|unsupported',
    });
  });

  it('picking a choice without a capability drops the record', async () => {
    await renderSettings({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate,landlock-fs,seccomp',
      loadLib: false,
    });

    await pick('QuickJS');

    expect(screen.queryByText('Jail notice')).not.toBeInTheDocument();
    expect(screen.queryByText('Layers')).not.toBeInTheDocument();
    expect(await savedJsOptions()).toEqual({ engine: 'quickjs', loadLib: false });
  });

  it('colors each notice by its tone and keeps its line breaks', async () => {
    await renderSettings({ engine: 'quickjs' });
    const toneBox = (tone: string) => document.querySelector(`[data-tone="${tone}"]`);

    await pick('V8, isolate only');
    expect(toneBox('caution')).toHaveClass('bg-amber-50', 'border-amber-300');

    await pick('V8, sandboxed');
    expect(toneBox('warning')).toHaveClass('bg-yellow-50', 'border-yellow-300');
    const body = screen.getByText(/Denylist caveat\./);
    expect(body).toHaveClass('whitespace-pre-line');
    expect(body.textContent).toBe('Denylist caveat.\nSecond line.');

    await pick('V8, no sandbox');
    expect(toneBox('danger')).toHaveClass('bg-red-50', 'border-red-300');
  });

  it('a pick waits for support, and only the last pick writes a record', async () => {
    const pending = deferred<JsEngineSupportMap>();
    getJsEngineSupport.mockReturnValueOnce(pending.promise);
    await renderSettings({ engine: 'quickjs' });

    await pick('V8, sandboxed');
    expect(screen.getByText('Checking support…')).toBeInTheDocument();
    await pick('V8, no sandbox');
    await act(async () => {
      pending.resolve(SUPPORT);
    });

    expect(getJsEngineSupport).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Checking support…')).not.toBeInTheDocument();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-unsandboxed',
      engineAccepted: 'v8-unsandboxed|',
    });
  });

  it('a pending pick is dropped when the user picks a choice without a capability', async () => {
    const pending = deferred<JsEngineSupportMap>();
    getJsEngineSupport.mockReturnValueOnce(pending.promise);
    await renderSettings({ engine: 'quickjs' });

    await pick('V8, sandboxed');
    await pick('QuickJS');
    await act(async () => {
      pending.resolve(SUPPORT);
    });

    expect(await savedJsOptions()).toEqual({ engine: 'quickjs' });
  });

  it('shows a failed fetch with Retry instead of an empty box', async () => {
    getJsEngineSupport.mockRejectedValueOnce(new Error('socket closed'));
    await renderSettings({ engine: 'v8-jail', engineAccepted: 'v8-jail|isolate' });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't check support: socket closed");
    // The notice is static, so it shows either way.
    expect(screen.getByText('Jail notice')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    });

    expect(getJsEngineSupport).toHaveBeenCalledTimes(2);
    expect(getJsEngineSupport).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Namespaces')).toBeInTheDocument();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate',
    });
  });

  it('a pick after a failed fetch fetches again before recording', async () => {
    getJsEngineSupport.mockRejectedValueOnce(new Error('socket closed'));
    await renderSettings({ engine: 'quickjs' });
    // Nothing to say about QuickJS, so the failure stays out of sight.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await pick('V8, sandboxed');

    expect(getJsEngineSupport).toHaveBeenCalledTimes(2);
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate,landlock-fs,seccomp',
    });
  });

  it('Save waits while a pick waits for support, then saves the record it wrote', async () => {
    const pending = deferred<JsEngineSupportMap>();
    getJsEngineSupport.mockReturnValueOnce(pending.promise);
    await renderSettings({ engine: 'quickjs' });
    // The first fetch alone doesn't hold Save; a pick does.
    expect(saveButton()).toBeEnabled();

    await pick('V8, sandboxed');
    expect(screen.getByText('Checking support…')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(saveButton()).toHaveAttribute('title', 'Waiting for support to record a pick');
    fireEvent.click(saveButton());
    expect(mockUpdateProject).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve(SUPPORT);
    });

    expect(saveButton()).toBeEnabled();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate,landlock-fs,seccomp',
    });
  });

  it('a pick whose fetch fails keeps waiting, and Retry records it', async () => {
    const pending = deferred<JsEngineSupportMap>();
    getJsEngineSupport.mockReturnValueOnce(pending.promise);
    await renderSettings({ engine: 'quickjs' });

    await pick('V8, sandboxed');
    await act(async () => {
      pending.reject(new Error('socket closed'));
    });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't check support: socket closed");
    expect(alert).toHaveTextContent('Save waits until support loads');
    expect(saveButton()).toBeDisabled();

    await act(async () => {
      fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(document.querySelector('[data-review-state]')).toBeNull();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate,landlock-fs,seccomp',
    });
  });

  it('a waiting pick stops holding Save once its tool is off', async () => {
    getJsEngineSupport.mockRejectedValueOnce(new Error('socket closed'));
    await renderSettings({ engine: 'quickjs' });
    getJsEngineSupport.mockRejectedValueOnce(new Error('socket closed'));
    await pick('V8, sandboxed');
    expect(saveButton()).toBeDisabled();

    await act(async () => {
      fireEvent.click(document.getElementById('tool-javascript')!);
    });

    expect(saveButton()).toBeEnabled();
  });

  it('re-clicking the selected choice after a failed fetch keeps its record', async () => {
    getJsEngineSupport.mockRejectedValue(new Error('socket closed'));
    await renderSettings({ engine: 'v8-jail', engineAccepted: 'v8-jail|isolate,seccomp' });
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check support");

    await pick('V8, sandboxed');

    expect(screen.getByRole('alert')).not.toHaveTextContent('Save waits');
    expect(saveButton()).toBeEnabled();
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate,seccomp',
    });
  });

  it("shows the server's backtick-marked commands as code and wraps long tokens", async () => {
    getJsEngineSupport.mockResolvedValue({
      ...SUPPORT,
      'v8-jail': {
        supported: true,
        layers: [
          { id: 'isolate', on: true },
          {
            id: 'cgroup',
            on: false,
            reason: 'The server sits in its unit cgroup (`/system.slice/x.service`).',
            fix: ['Add `DelegateSubgroup=server`, then `systemctl daemon-reload`.'],
          },
        ],
      },
    });
    await renderSettings({ engine: 'v8-jail', engineAccepted: 'v8-jail|isolate' });

    const cgroup = screen.getByText('Cgroup').closest('li')!;
    expect(cgroup.textContent).not.toContain('`');
    expect(within(cgroup).getByText('DelegateSubgroup=server').tagName).toBe('CODE');
    expect(within(cgroup).getByText('systemctl daemon-reload').tagName).toBe('CODE');
    expect(within(cgroup).getByText('/system.slice/x.service').tagName).toBe('CODE');
    expect(document.querySelector('[data-tone="warning"]')!.parentElement).toHaveClass(
      'break-words'
    );
  });

  it('shows nothing extra for an off layer without reason or fix', async () => {
    getJsEngineSupport.mockResolvedValue({
      ...SUPPORT,
      'v8-jail': {
        supported: true,
        layers: [
          { id: 'isolate', on: true },
          { id: 'cgroup', on: false, fix: [] },
        ],
      },
    });
    await renderSettings({ engine: 'v8-jail', engineAccepted: 'v8-jail|isolate' });

    expect(screen.getByText('Cgroup').closest('li')!.textContent).toBe('✗Cgroupoff');
  });

  it('marks a layer this client has no name for as outside the acceptance', async () => {
    getJsEngineSupport.mockResolvedValue({
      ...SUPPORT,
      'v8-jail': {
        supported: true,
        layers: [
          { id: 'isolate', on: true },
          { id: 'landlock-ioctl', on: true },
        ],
      },
    } as unknown as JsEngineSupportMap);
    await renderSettings({ engine: 'quickjs' });

    await pick('V8, sandboxed');

    expect(screen.getByText('landlock-ioctl').closest('li')).toHaveTextContent(
      "Accepting doesn't cover this layer"
    );
    expect(await savedJsOptions()).toEqual({
      engine: 'v8-jail',
      engineAccepted: 'v8-jail|isolate',
    });
  });

  it('uses the shared capability ids', () => {
    expect(ENGINE_OPTION.choices.slice(1).map(c => c.capability)).toEqual([
      jsEngineCapability('v8-jail'),
      jsEngineCapability('v8-isolate'),
      jsEngineCapability('v8-unsandboxed'),
    ]);
  });
});
