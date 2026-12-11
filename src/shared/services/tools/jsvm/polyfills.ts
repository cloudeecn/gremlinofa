/**
 * Polyfills for QuickJS browser compatibility
 *
 * Injects common browser/Node.js globals that libraries expect.
 * QuickJS-ng has ES2023 core but lacks Web APIs. The sources live in
 * `polyfillSources.ts`, shared with the V8 engine.
 */

import type { QuickJSContext } from 'quickjs-emscripten-core';
import { SHARED_POLYFILL_SOURCES } from './polyfillSources';

/**
 * Inject all polyfills into a QuickJS context.
 */
export function injectPolyfills(context: QuickJSContext): void {
  for (const polyfill of SHARED_POLYFILL_SOURCES) {
    const result = context.evalCode(polyfill.code);
    if (result.error) {
      console.error('Failed to inject %s polyfill', polyfill.name);
      result.error.dispose();
    } else {
      result.value.dispose();
    }
  }
}
