import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // All 10 test files reset their own DB/mocks/servers, so sharing module graphs across
    // a small thread pool avoids paying 10x cold Express/jsdom/better-sqlite3 import costs.
    pool: 'threads',
    isolate: false,
    maxWorkers: 4,
    include: ['tests/**/*.test.ts'],
    // config.ts loads .env at import time and never overrides a variable that is already set,
    // so pin every variable here: a developer's .env must not leak into the tests.
    env: {
      DOTENV_CONFIG_PATH: '/dev/null',
      DB_PATH: ':memory:',
      API_PASSWORD: 'test-secret',
      WEB_PASSWORD: 'test-web',
      WEB_ADMIN_USERNAME: '',
      TRUST_PROXY: '',
      CORS_ORIGIN: '',
      HOST: '',
      PORT: '',
      POLL_TIMEOUT_MS: '',
      SESSION_RETENTION_DAYS: '',
    },
  },
});
