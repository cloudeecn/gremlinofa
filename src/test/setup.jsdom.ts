import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { registerCommonTestSetup, registerJsdomGlobalReset } from './setupCommon';

registerCommonTestSetup();
registerJsdomGlobalReset();

// Explicit unmount ensures DOM trees never leak across tests or files when
// workers reuse a shared jsdom instance (isolate: false).
afterEach(() => {
  cleanup();
});
