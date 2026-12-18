/**
 * Text forms of guest values, shared by every engine of the javascript tool.
 *
 * Both functions take dumped values: QuickJS `dump` output, or the V8 engine
 * host's decoding of the same dump. A guest error therefore arrives as a plain
 * `{ name, message, stack }` object, never as an `Error` instance. No imports,
 * so the engine host bundle can use this module as-is.
 */

export const JS_TIMEOUT_MESSAGE = 'Error: Execution timeout (300s)';

/**
 * How many arrays and objects deep a printed value may nest. Past it the
 * call fails: the indented text grows with the square of the depth, and
 * `JSON.stringify` runs out of stack a few thousand levels down.
 */
export const MAX_PRINTED_DEPTH = 1000;
/** The `RangeError` a console call throws for a value nested past the limit */
export const TOO_DEEP_TO_PRINT_MESSAGE = `A value nested more than ${MAX_PRINTED_DEPTH} levels deep can't be printed`;
/** The tool's answer to a result nested past the limit */
export const RESULT_TOO_DEEP_MESSAGE = `Error: The result is nested more than ${MAX_PRINTED_DEPTH} levels deep`;

/** Whether arrays and objects in `value` nest more than `MAX_PRINTED_DEPTH` deep, found without recursion. */
export function nestedTooDeep(value: unknown): boolean {
  const pending: Array<[node: object, depth: number]> = [];
  if (typeof value === 'object' && value !== null) pending.push([value, 1]);
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [node, depth] = next;
    if (depth > MAX_PRINTED_DEPTH) return true;
    for (const child of Object.values(node)) {
      if (typeof child === 'object' && child !== null) pending.push([child, depth + 1]);
    }
  }
  return false;
}

/**
 * A console argument or a returned value as text. Throws a `RangeError`
 * (`TOO_DEEP_TO_PRINT_MESSAGE`) for a value nested past `MAX_PRINTED_DEPTH`.
 */
export function stringifyJsValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'function') return '[Function]';
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }
  if (nestedTooDeep(value)) throw new RangeError(TOO_DEEP_TO_PRINT_MESSAGE);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * The first line of V8's default stack text (`Error.prototype.toString`), which
 * a stack carries when no `Error.prepareStackTrace` formatted it.
 */
function defaultStackHeader(err: Record<string, unknown>): string {
  const name = err.name === undefined ? 'Error' : String(err.name);
  const message = err.message === undefined ? '' : String(err.message);
  if (!name) return message;
  return message ? `${name}: ${message}` : name;
}

/**
 * A thrown or rejected value as `Name: message`, plus the stack on the next
 * line when there is one. A stack that already starts with that header
 * (V8's default format) isn't given a second one. QuickJS's interrupt error
 * (message `interrupted`) reads as the timeout text.
 */
export function formatJsError(errorValue: unknown): string {
  if (typeof errorValue === 'object' && errorValue !== null) {
    const err = errorValue as Record<string, unknown>;
    if (err.message === 'interrupted') {
      return JS_TIMEOUT_MESSAGE;
    }
    const base = `${err.name || 'Error'}: ${err.message || String(errorValue)}`;
    if (typeof err.stack !== 'string') return base;
    let stack = err.stack;
    const header = defaultStackHeader(err);
    if (header && stack.startsWith(`${header}\n`)) stack = stack.slice(header.length + 1);
    else if (header && stack === header) stack = '';
    return `${base}\n${stack}`;
  }
  return String(errorValue);
}
