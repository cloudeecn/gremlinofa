import { describe, expect, it } from 'vitest';
import {
  JS_TIMEOUT_MESSAGE,
  MAX_PRINTED_DEPTH,
  TOO_DEEP_TO_PRINT_MESSAGE,
  formatJsError,
  nestedTooDeep,
  stringifyJsValue,
} from '../jsFormat';

/** Arrays nested `depth` levels deep, the innermost holding `leaf` */
function nestedArrays(depth: number, leaf: unknown = 1): unknown {
  let value: unknown = [leaf];
  for (let level = 1; level < depth; level++) value = [value];
  return value;
}

describe('stringifyJsValue nesting', () => {
  it(`prints ${MAX_PRINTED_DEPTH} levels and throws a RangeError at ${MAX_PRINTED_DEPTH + 1}, arrays and objects alike`, () => {
    expect(nestedTooDeep(nestedArrays(MAX_PRINTED_DEPTH))).toBe(false);
    expect(stringifyJsValue(nestedArrays(MAX_PRINTED_DEPTH))).toMatch(/^\[\n {2}\[/);
    expect(nestedTooDeep(nestedArrays(MAX_PRINTED_DEPTH + 1))).toBe(true);
    expect(() => stringifyJsValue(nestedArrays(MAX_PRINTED_DEPTH + 1))).toThrow(
      new RangeError(TOO_DEEP_TO_PRINT_MESSAGE)
    );
    // Objects inside arrays inside objects count the same, and so does the last branch
    const mixed = { a: 1, b: [{ c: nestedArrays(MAX_PRINTED_DEPTH - 3) }] };
    expect(nestedTooDeep(mixed)).toBe(false);
    expect(nestedTooDeep({ first: 1, last: [{ c: nestedArrays(MAX_PRINTED_DEPTH - 2) }] })).toBe(
      true
    );
  });

  it('leaves wide shallow values and primitives alone', () => {
    const wide = Array.from({ length: 10_000 }, (_, index) => ({ index, tags: ['a', 'b'] }));
    expect(nestedTooDeep(wide)).toBe(false);
    expect(stringifyJsValue(wide)).toContain('"index": 9999');
    for (const primitive of ['text', 1, null, undefined, true]) {
      expect(nestedTooDeep(primitive)).toBe(false);
    }
  });
});

describe('formatJsError', () => {
  it('puts the frames under the Name: message header', () => {
    expect(
      formatJsError({ name: 'TypeError', message: 'bad', stack: '    at f (eval.js:1)\n' })
    ).toBe('TypeError: bad\n    at f (eval.js:1)\n');
    expect(formatJsError({ name: 'Error', message: 'x' })).toBe('Error: x');
  });

  it("doesn't repeat a header the stack already starts with (V8's default format)", () => {
    expect(
      formatJsError({ name: 'Error', message: 'x', stack: 'Error: x\n    at eval.js:1:67' })
    ).toBe('Error: x\n    at eval.js:1:67');
    expect(formatJsError({ name: 'RangeError', message: '', stack: 'RangeError\n    at a' })).toBe(
      'RangeError: [object Object]\n    at a'
    );
    expect(formatJsError({ name: 'Error', message: 'x', stack: 'Error: x' })).toBe('Error: x\n');
  });

  it('keeps a stack that only looks similar', () => {
    expect(formatJsError({ name: 'Error', message: 'x', stack: 'Error: xy\n    at a' })).toBe(
      'Error: x\nError: xy\n    at a'
    );
  });

  it('reads QuickJS interrupts as the timeout and primitives as text', () => {
    expect(formatJsError({ message: 'interrupted' })).toBe(JS_TIMEOUT_MESSAGE);
    expect(formatJsError('str')).toBe('str');
    expect(formatJsError(null)).toBe('null');
  });
});
