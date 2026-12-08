import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { createApp, type CreateAppOptions } from '../src/app.js';
import { config, type Config } from '../src/config.js';
import * as db from '../src/db.js';
import type { ScryptParams } from '../src/passwords.js';
import { createPollRegistry, type PollRegistry } from '../src/pollManager.js';

/** Low-cost scrypt params for tests that do not check the production cost itself. */
export const FAST_SCRYPT_PARAMS: ScryptParams = { N: 16, r: 1, p: 1 };

export function basicAuth(callerId: string, password: string): string {
  return 'Basic ' + Buffer.from(`${callerId}:${password}`, 'utf8').toString('base64');
}

/** vitest.config.ts sets API_PASSWORD, so this is the password the default test app expects. */
export const VALID_AUTH = basicAuth('test-caller', config.apiPassword);

export interface TestServerHost {
  baseUrl: string;
  /** This app's long-poll waiters; replaced on every `reset()`. */
  readonly polls: PollRegistry;
  /** Swaps in a fresh Express app and PollRegistry on the same listening socket. */
  reset: (overrides?: Partial<Config>, appOptions?: CreateAppOptions) => void;
  close: () => Promise<void>;
}

/**
 * Starts one listening HTTP server whose Express app and PollRegistry can be swapped between
 * tests via `reset()`. Avoids per-test socket bind/teardown and keeps HTTP keep-alive warm while
 * giving every test fresh app state (rate limiters, login backoff, config, polls).
 */
export async function startTestServerHost(
  defaultOverrides: Partial<Config> = {},
  defaultAppOptions: CreateAppOptions = {}
): Promise<TestServerHost> {
  let polls = createPollRegistry();
  let app = createApp({ ...config, ...defaultOverrides }, polls, defaultAppOptions);
  const server = http.createServer((req, res) => app(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    get polls() {
      return polls;
    },
    reset(overrides: Partial<Config> = {}, appOptions: CreateAppOptions = {}) {
      polls.cancelAll();
      polls = createPollRegistry();
      app = createApp({ ...config, ...defaultOverrides, ...overrides }, polls, {
        ...defaultAppOptions,
        ...appOptions,
      });
    },
    close: () =>
      new Promise<void>(resolve => {
        polls.cancelAll();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Clears every row from the active database without rebuilding its schema. */
export function clearDatabase(): void {
  db.getDatabase().exec(
    'DELETE FROM requests; DELETE FROM messages; DELETE FROM sessions; DELETE FROM users;'
  );
}

export interface CallOptions {
  method?: string;
  /** Objects are sent as JSON; strings are sent verbatim with a JSON content type. */
  body?: unknown;
  /** null sends no Authorization header. */
  auth?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export function makeCaller(baseUrl: string) {
  return (
    path: string,
    { method = 'GET', body, auth = VALID_AUTH, headers, signal }: CallOptions = {}
  ) => {
    const requestHeaders: Record<string, string> = { ...headers };
    if (auth !== null) requestHeaders.Authorization = auth;
    if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      signal,
    });
  };
}

/** What the web UI's respond route does: record the answer, then wake the long-polls. */
export function answerAsHuman(
  polls: PollRegistry,
  sessionId: string,
  requestId: string,
  content: string
) {
  const result = db.answerRequest({
    requestId,
    sessionId,
    messageId: crypto.randomBytes(16).toString('hex'),
    content,
  });
  if (result.answered) {
    polls.notifyAnswered(requestId, content);
  }
  return result;
}
