/**
 * JavaScript Execution Tool
 *
 * Client-side tool that executes JavaScript code in a sandbox: QuickJS
 * in-process (JsVMContext), or one of the server's V8 engines
 * (`ToolContext.jsEngines`) when the `engine` option picks one.
 *
 * Each tool call creates a fresh execution context. Library scripts from /lib are
 * loaded and their output is always shown (no first-call tracking).
 *
 * This is a stateless tool - all state is passed via toolOptions and context.
 */

import type {
  ClientSideTool,
  SelectChoice,
  ToolContext,
  ToolOptions,
  ToolResult,
  ToolStreamEvent,
} from '../../protocol/types';
import {
  JAIL_CLONE_RULE,
  JAIL_DENIED_COMMANDS,
  JAIL_DENIED_SYSCALLS,
  JAIL_DENYLIST_CAVEAT,
  JAIL_RLIMIT_SYSCALLS,
  JAIL_SIGNAL_SYSCALLS,
} from '../../protocol/jsJailPolicy';
import { JsVMContext } from './jsvm/JsVMContext';
import { createFsOps } from './jsvm/fsOps';
import { RESULT_TOO_DEEP_MESSAGE, stringifyJsValue } from './jsvm/jsFormat';
import {
  JS_ENGINE_OPTION_ID,
  jsEngineCapability,
  jsLayersDroppedMessage,
  jsModeUnavailableMessage,
  jsReviewNeededMessage,
  jsRunScope,
  jsServerModeOnlyMessage,
  loadJsLibs,
  resolveEngine,
  type ConsoleEntry,
  type JsAcceptedRecord,
  type JsEngineRuntime,
  type JsHostAccess,
  type JsLayerId,
  type JsRunResult,
  type MissingJsLayer,
  type V8EngineMode,
} from './jsvm/jsEngine';

/**
 * Format output with optional library logs, console output, and result
 */
function formatOutput(
  resultStr: string,
  libraryOutput: ConsoleEntry[],
  consoleOutput: ConsoleEntry[]
): string {
  const parts: string[] = [];
  let hasConsoleOutput = false;

  // Format a single console entry - omit level prefix if level is undefined
  const formatEntry = (entry: ConsoleEntry): string => {
    return entry.level ? `[${entry.level}] ${entry.message}` : entry.message;
  };

  if (libraryOutput.length) {
    hasConsoleOutput = true;
    for (const entry of libraryOutput) {
      parts.push(formatEntry(entry));
    }
  }

  if (consoleOutput.length) {
    hasConsoleOutput = true;
    parts.push('=== Console output ===');
    for (const entry of consoleOutput) {
      parts.push(formatEntry(entry));
    }
  }

  if (hasConsoleOutput) {
    parts.push('=== Result ===');
  }

  parts.push(resultStr ?? '(no output)');

  return parts.join('\n');
}

/** Wrap code in an async IIFE so await works at top level and the return value is captured */
function wrapCode(code: string): string {
  return `(async () => {"use strict"; ${code} })()`;
}

function formatRunResult(
  result: { value: unknown; consoleOutput: ConsoleEntry[]; isError: boolean },
  libraryOutput: ConsoleEntry[]
): ToolResult {
  if (result.isError) {
    return {
      content: formatOutput(String(result.value), libraryOutput, result.consoleOutput),
      isError: true,
    };
  }
  let text: string;
  try {
    text = stringifyJsValue(result.value);
  } catch (error) {
    // The only throw: a result nested too deep to print
    if (!(error instanceof RangeError)) throw error;
    return {
      content: formatOutput(RESULT_TOO_DEEP_MESSAGE, libraryOutput, result.consoleOutput),
      isError: true,
    };
  }
  return { content: formatOutput(text, libraryOutput, result.consoleOutput) };
}

/**
 * Layers the user accepted that the live engine host lacks, with the probe's
 * reason for each. The reasons are best effort: a failed probe read only
 * drops them.
 */
async function findMissingLayers(
  runtime: JsEngineRuntime,
  mode: V8EngineMode,
  accepted: readonly JsLayerId[],
  active: readonly JsLayerId[]
): Promise<MissingJsLayer[]> {
  const missingIds = accepted.filter(id => !active.includes(id));
  if (missingIds.length === 0) return [];
  let reasons = new Map<JsLayerId, string | undefined>();
  try {
    const support = await runtime.getSupport();
    reasons = new Map(support[mode].layers.map(layer => [layer.id, layer.reason]));
  } catch (error) {
    console.debug('[jsTool] getSupport failed while explaining missing layers:', error);
  }
  return missingIds.map(id => ({ id, reason: reasons.get(id) }));
}

/**
 * Run on a V8 engine after checking the accepted record against the layers
 * of the engine host the code will run on. Any mismatch fails the call
 * without running anything: falling back to QuickJS or a weaker mode would
 * change the threat model the user accepted.
 */
async function executeOnV8(
  mode: V8EngineMode,
  record: JsAcceptedRecord | null,
  code: string,
  toolOptions: ToolOptions | undefined,
  context: ToolContext
): Promise<ToolResult> {
  const runtime = context.jsEngines;
  if (!runtime) {
    return { content: jsServerModeOnlyMessage(mode), isError: true };
  }
  if (!record || record.unsupported || record.mode !== mode) {
    return { content: jsReviewNeededMessage(mode), isError: true };
  }

  const memoriesWritable = toolOptions?.memoriesWritable === true;
  let access: JsHostAccess;
  try {
    access = await runtime.acquireHost(
      mode,
      jsRunScope({ projectId: context.projectId, namespace: context.namespace, memoriesWritable })
    );
  } catch (error) {
    access = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!access.ok) {
    return { content: jsModeUnavailableMessage(mode, access.reason), isError: true };
  }

  const host = access.lease;
  try {
    const missing = await findMissingLayers(runtime, mode, record.layers, host.layers);
    if (missing.length > 0) {
      return { content: jsLayersDroppedMessage(record.layers, missing), isError: true };
    }

    const libs = await loadJsLibs(context.vfsAdapter, {
      loadShareLib: toolOptions?.loadShareLib === true,
      loadLib: toolOptions?.loadLib === true,
    });
    let result: JsRunResult;
    try {
      result = await host.run({
        code: wrapCode(code),
        libs,
        fs: createFsOps(context.vfsAdapter, { namespace: context.namespace, memoriesWritable }),
        signal: context.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: `Error: ${message}`, isError: true };
    }
    return formatRunResult(result, result.libraryConsoleOutput);
  } finally {
    host.release();
  }
}

/**
 * Execute JavaScript code in a fresh context of the resolved engine.
 */
// eslint-disable-next-line require-yield -- Simple tool: generator for interface compatibility, no streaming events
async function* executeJavaScript(
  input: Record<string, unknown>,
  toolOptions?: ToolOptions,
  context?: ToolContext
): AsyncGenerator<ToolStreamEvent, ToolResult, void> {
  const code = input.code;
  if (!code || typeof code !== 'string') {
    return {
      content: 'Error: code parameter is required and must be a string',
      isError: true,
    };
  }

  if (!context?.vfsAdapter) {
    return {
      content: 'Error: vfsAdapter is required in context',
      isError: true,
    };
  }

  const engine = resolveEngine(toolOptions);
  if (!engine.runsQuickJs) {
    return executeOnV8(engine.mode as V8EngineMode, engine.record, code, toolOptions, context);
  }

  // Get lib loading options (UI initializes to true when tool is enabled)
  // Cast to boolean since toolOptions values can be boolean | string | ModelReference
  const loadLib = toolOptions?.loadLib === true;
  const loadShareLib = toolOptions?.loadShareLib === true;

  // Create fresh context for this execution
  const vm = await JsVMContext.create(context.vfsAdapter, loadLib, loadShareLib, {
    namespace: context.namespace,
    memoriesWritable: toolOptions?.memoriesWritable === true,
  });

  try {
    const result = await vm.evaluate(wrapCode(code));
    // Always show library output (no first-call tracking)
    return formatRunResult(result, vm.getLibraryLogs());
  } finally {
    vm.dispose();
  }
}

function namesOf(rules: readonly { name: string }[]): string {
  return rules.map(rule => rule.name).join(', ');
}

/** The jail's seccomp policy in a few sentences, from the same names the filter is built from. */
const JAIL_POLICY_SUMMARY = [
  `Seccomp denies ${namesOf(JAIL_DENIED_SYSCALLS)}.`,
  `Signals and resource limits (${namesOf([...JAIL_SIGNAL_SYSCALLS, ...JAIL_RLIMIT_SYSCALLS])}) reach only the engine host itself.`,
  `Setting which process a file signals (${JAIL_DENIED_COMMANDS.map(rule => `${rule.name} ${rule.commands.join(' / ')}`).join(', ')}) is denied.`,
  JAIL_CLONE_RULE,
  JAIL_DENYLIST_CAVEAT,
].join(' ');

const ENGINE_CHOICES: SelectChoice[] = [
  { value: 'quickjs', label: 'QuickJS' },
  {
    value: 'v8-jail',
    label: 'V8, sandboxed',
    capability: jsEngineCapability('v8-jail'),
    notice: {
      tone: 'warning',
      title: 'Sandboxed, with a syscall denylist',
      body: JAIL_POLICY_SUMMARY,
    },
  },
  {
    value: 'v8-isolate',
    label: 'V8, isolate only',
    capability: jsEngineCapability('v8-isolate'),
    notice: {
      tone: 'caution',
      title: 'One wall: the V8 isolate',
      body: "The isolate can't reach Node, files or the network. The gap is a V8 bug: Node doesn't treat JavaScript-only V8 bugs as security issues and runs an older V8, so known exploits can still work. One would land in a separate process running as the server's OS user (its files, the network). Pick V8, sandboxed if the model reads web pages or other people's text.",
    },
  },
  {
    value: 'v8-unsandboxed',
    label: 'V8, no sandbox',
    capability: jsEngineCapability('v8-unsandboxed'),
    notice: {
      tone: 'danger',
      title: 'No sandbox',
      body: "Node's own docs say vm is not a security mechanism, and one line of JavaScript escapes it. Escaped code runs as the server's OS user with Node's APIs: the permission model blocks file and process access only as a seat belt that malicious code can get around, and it doesn't cover network. Basically YOLO mode; use at your own risk.",
    },
  },
];

/** Render JS tool input - show code directly */
function renderJsInput(input: Record<string, unknown>): string {
  const code = input.code;
  if (typeof code === 'string') {
    return code;
  }
  return '';
}

/**
 * JavaScript execution tool definition.
 * Stateless - all configuration passed via toolOptions and context.
 */
export const jsTool: ClientSideTool = {
  name: 'javascript',
  displayName: 'JavaScript Execution',
  displaySubtitle: 'Run JavaScript: QuickJS anywhere, V8 engines in server mode',
  hostBridgeable: true,
  optionDefinitions: [
    {
      type: 'select',
      id: JS_ENGINE_OPTION_ID,
      label: 'Engine',
      subtitle:
        'QuickJS runs everywhere. V8 needs server mode and runs CPU-heavy code roughly 2 to 100 times faster.',
      default: 'quickjs',
      choices: ENGINE_CHOICES,
    },
    {
      type: 'boolean',
      id: 'loadLib',
      label: 'Load /lib Scripts',
      subtitle: 'Auto-load .js files from /lib when JS session starts',
      default: true,
    },
    {
      type: 'boolean',
      id: 'loadShareLib',
      label: 'Load /share/lib Scripts',
      subtitle: 'Auto-load .js files from /share/lib (shared across namespaces)',
      default: true,
    },
    {
      type: 'boolean',
      id: 'memoriesWritable',
      label: 'Writable /memories',
      subtitle:
        'Let fs calls create, edit, rename and delete memory files. Off keeps /memories read-only for the memory tool.',
      default: false,
    },
  ],
  // Only the engine line differs between engines; it follows the tool options
  // alone, so the prompt cache holds until the user changes the engine.
  description: options => {
    const v8 = !resolveEngine(options).runsQuickJs;
    return `
Execute JavaScript in a ${v8 ? 'V8 sandbox (ES2024)' : 'QuickJS sandbox (ES2023)'}. Code runs inside an async function body, so use \`return\` to output values and \`await\` is supported at top level.
  - Usage: calculations, data transformation, string/JSON processing, algorithm implementation, file operations.
  - Available APIs: ${v8 ? 'ES2024' : 'ES2023'} core, setTimeout (honors the real delay — use it to sleep), TextEncoder/TextDecoder, atob/btoa, console, Promise/async-await, halt.
  - fs API (async only, use with await): fs.readFile, fs.writeFile, fs.appendFile, fs.exists, fs.mkdir, fs.readdir, fs.unlink, fs.rmdir, fs.rm, fs.rename, fs.stat.
    - readFile(path) returns ArrayBuffer (binary), readFile(path, 'utf-8') returns string.
    - writeFile(path, data) accepts string or ArrayBuffer for binary files.
    - appendFile(path, text) appends a string in one call — cheaper and race-free compared with read + writeFile.
    - writeFile, appendFile and mkdir create missing parent directories. mkdir(path, {recursive: true}) also succeeds if the directory exists.
    - rm(pathOrPaths, {recursive, force}) deletes a path or an array of paths in one call (much faster than looping unlink). Directories need recursive: true; force ignores missing paths. If some fail, the rest are still deleted and the error lists the failures.
    - stat() returns {isFile, isDirectory, size, readonly, mtime, isBinary, mime}.
    - Example: \`const data = await fs.readFile('/data.json', 'utf-8'); return JSON.parse(data);\`
    - Note: ${options.memoriesWritable === true ? '/memories is writable (shared with the memory tool).' : '/memories is read-only.'}
  - halt(message): Immediately stops execution and outputs message at ERROR level.
  - Limitations: No fetch or DOM. setInterval fires once only (but honors its delay). Total run time is capped at 300s, so a long setTimeout can hit that cap. No ES modules.
  - Each call runs in a fresh context. Variables do NOT persist between calls. To persist data, use the fs API to write to files.
  - If /share/lib exists, its .js files are pre-loaded first (shared across namespaces). Then /lib scripts are loaded (per-project).
  - Output example: \`return 1 + 1\` → 2`;
  },
  iconInput: '📜',
  renderInput: renderJsInput,
  inputSchema: {
    type: 'object',
    properties: {
      code: {
        type: 'string',
        description: `
JavaScript code to execute. Use \`return\` to output values. Console output is also captured. Each call runs in isolated context - use fs API to persist data between calls.
Examples: 
  - \`return Math.sqrt(144) + 2 ** 10\` → 1036
  - \`return JSON.parse('{"a":1}').a\` → 1
  - \`return [1,2,3].map(x => x * 2)\` → [2,4,6]
  - \`return btoa('hello')\` → "aGVsbG8="
  - \`return {score: 5}\` → {score: 5}
  - \`await fs.writeFile('/cache.json', JSON.stringify({x: 1})); return 'saved';\``,
      },
    },
    required: ['code'],
  },
  execute: executeJavaScript,
};
