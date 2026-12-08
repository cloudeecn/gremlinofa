// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WebSocket } from 'ws';
import { WebSocketTransportServer } from '../websocketTransport';
import type { GremlinServer } from '../../shared/engine/GremlinServer';
import { ProtocolError } from '../../shared/protocol/protocolError';
import type {
  ErrorEnvelope,
  ResponseEnvelope,
  StreamEndEnvelope,
  StreamEventEnvelope,
} from '../../shared/protocol/protocol';

type ServerMessage =
  ResponseEnvelope | StreamEventEnvelope | StreamEndEnvelope | ErrorEnvelope | { kind: 'pong' };

function createMockServer(): GremlinServer {
  return {
    handleRequest: vi.fn(),
    handleStream: vi.fn(),
  } as unknown as GremlinServer;
}

/** Connect a ws client and wait for the connection to open. */
function connectClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

/** Connect a ws client and also capture the server-side socket once registered. */
async function connectClientPair(
  transport: WebSocketTransportServer,
  port: number
): Promise<{ ws: WebSocket; serverWs: WebSocket }> {
  const serverConnected = new Promise<WebSocket>(resolve => {
    transport.rawServer.once('connection', sock => resolve(sock));
  });
  const [ws, serverWs] = await Promise.all([connectClient(port), serverConnected]);
  return { ws, serverWs };
}

/** Read the next JSON message from a WebSocket. */
function nextMessage(ws: WebSocket): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('message timeout')), 5000);
    ws.once('message', (data: Buffer) => {
      clearTimeout(timeout);
      resolve(JSON.parse(data.toString()) as ServerMessage);
    });
  });
}

/**
 * Connect and complete a successful `init` so the per-connection auth gate
 * lets subsequent data RPCs through. Under the mock server, `init` resolves
 * (any value) so handleOneShot replies with a response envelope, which marks
 * the session authenticated. Consumes the init response before returning.
 */
async function connectAndAuth(
  transport: WebSocketTransportServer,
  port: number
): Promise<{ ws: WebSocket; serverWs: WebSocket }> {
  const { ws, serverWs } = await connectClientPair(transport, port);
  const res = nextMessage(ws);
  ws.send(
    JSON.stringify({
      kind: 'request',
      requestId: 'init_auth',
      method: 'init',
      params: { cek: 'test-cek' },
    })
  );
  const msg = await res;
  if (msg.kind !== 'response') {
    throw new Error(`init did not succeed in test setup: ${JSON.stringify(msg)}`);
  }
  return { ws, serverWs };
}

/** Resolve with the close code when the socket closes. */
function nextClose(ws: WebSocket): Promise<number> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(1005);
  return new Promise(resolve => ws.once('close', code => resolve(code)));
}

/** Collect messages until a stream_end is received. */
async function collectStream(ws: WebSocket): Promise<ServerMessage[]> {
  const messages: ServerMessage[] = [];
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('stream timeout')), 5000);
    const handler = (data: Buffer) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      messages.push(msg);
      if (msg.kind === 'stream_end') {
        clearTimeout(timeout);
        ws.removeListener('message', handler);
        resolve(messages);
      }
    };
    ws.on('message', handler);
  });
}

describe('WebSocketTransportServer', () => {
  let mockServer: GremlinServer;
  let transport: WebSocketTransportServer;
  let port: number;

  beforeEach(async () => {
    mockServer = createMockServer();
    // Use port 0 to get a random available port
    transport = new WebSocketTransportServer({
      port: 0,
      host: '127.0.0.1',
      server: mockServer,
    });
    // Wait for the server to start listening
    await new Promise<void>(resolve => {
      transport.rawServer.on('listening', resolve);
    });
    const addr = transport.rawServer.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterEach(async () => {
    try {
      await transport.close();
    } catch {
      // Already closed by the test
    }
  });

  // --------------------------------------------------------------------------
  // Connection tracking
  // --------------------------------------------------------------------------

  describe('connection lifecycle', () => {
    it('should track connected clients', async () => {
      expect(transport.connectionCount).toBe(0);
      const { ws, serverWs } = await connectClientPair(transport, port);
      expect(transport.connectionCount).toBe(1);

      const serverClosed = nextClose(serverWs);
      ws.close();
      await serverClosed;
      expect(transport.connectionCount).toBe(0);
    });
  });

  // --------------------------------------------------------------------------
  // One-shot dispatch
  // --------------------------------------------------------------------------

  describe('one-shot request', () => {
    it('should dispatch a request and return response', async () => {
      (mockServer.handleRequest as ReturnType<typeof vi.fn>).mockResolvedValue({
        projects: [],
      });

      const { ws } = await connectAndAuth(transport, port);
      const msgPromise = nextMessage(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_1',
          method: 'listProjects',
          params: {},
        })
      );

      const response = await msgPromise;
      expect(response.kind).toBe('response');
      expect((response as ResponseEnvelope).requestId).toBe('req_1');
      expect((response as ResponseEnvelope).result).toEqual({ projects: [] });

      ws.close();
    });

    it('should return error envelope on handler throw', async () => {
      // init must succeed (to pass the auth gate) while the target method
      // throws — branch on the method in the mock.
      (mockServer.handleRequest as ReturnType<typeof vi.fn>).mockImplementation(
        (method: string) => {
          if (method === 'init') return Promise.resolve({ ok: true });
          return Promise.reject(new Error('something broke'));
        }
      );

      const { ws } = await connectAndAuth(transport, port);
      const msgPromise = nextMessage(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_2',
          method: 'listProjects',
          params: {},
        })
      );

      const response = await msgPromise;
      expect(response.kind).toBe('error');
      expect((response as ErrorEnvelope).code).toBe('INTERNAL_ERROR');
      expect((response as ErrorEnvelope).message).toBe('something broke');

      ws.close();
    });

    it('still answers when the error data cannot be encoded', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      (mockServer.handleRequest as ReturnType<typeof vi.fn>).mockImplementation(
        (method: string) => {
          if (method === 'init') return Promise.resolve({ ok: true });
          // JSON.stringify throws on a BigInt
          return Promise.reject(new ProtocolError('INTERNAL_ERROR', 'boom', { size: 1n }));
        }
      );

      const { ws } = await connectAndAuth(transport, port);
      const msgPromise = nextMessage(ws);
      ws.send(
        JSON.stringify({ kind: 'request', requestId: 'req_3', method: 'listProjects', params: {} })
      );

      const response = (await msgPromise) as ErrorEnvelope;
      expect(response).toMatchObject({ kind: 'error', requestId: 'req_3', message: 'boom' });
      expect(response.data).toBeUndefined();

      ws.close();
      consoleError.mockRestore();
    });
  });

  // --------------------------------------------------------------------------
  // Stream dispatch
  // --------------------------------------------------------------------------

  describe('stream dispatch', () => {
    it('should stream events and send stream_end', async () => {
      async function* fakeStream() {
        yield { type: 'loop_started', loopId: 'loop_1' };
        yield { type: 'message_created', message: { id: 'm1' } };
      }
      (mockServer.handleStream as ReturnType<typeof vi.fn>).mockReturnValue(fakeStream());

      const { ws } = await connectAndAuth(transport, port);
      const messagesPromise = collectStream(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_3',
          method: 'runLoop',
          params: { chatId: 'c1', mode: 'send', content: 'hello' },
        })
      );

      const messages = await messagesPromise;
      expect(messages).toHaveLength(3); // 2 events + 1 stream_end

      expect(messages[0].kind).toBe('stream_event');
      expect((messages[0] as StreamEventEnvelope).seq).toBe(0);

      expect(messages[1].kind).toBe('stream_event');
      expect((messages[1] as StreamEventEnvelope).seq).toBe(1);

      expect(messages[2].kind).toBe('stream_end');
      expect((messages[2] as StreamEndEnvelope).status).toBe('complete');

      ws.close();
    });

    it('should send error + stream_end on generator throw', async () => {
      async function* failingStream() {
        yield { type: 'loop_started', loopId: 'loop_1' };
        throw new Error('stream failed');
      }
      (mockServer.handleStream as ReturnType<typeof vi.fn>).mockReturnValue(failingStream());

      const { ws } = await connectAndAuth(transport, port);
      const messagesPromise = collectStream(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_4',
          method: 'attachChat',
          params: { chatId: 'c1' },
        })
      );

      const messages = await messagesPromise;
      // event + error + stream_end
      const errorMsg = messages.find(m => m.kind === 'error') as ErrorEnvelope;
      expect(errorMsg).toBeDefined();
      expect(errorMsg.message).toBe('stream failed');

      const endMsg = messages.find(m => m.kind === 'stream_end') as StreamEndEnvelope;
      expect(endMsg).toBeDefined();
      expect(endMsg.status).toBe('error');

      ws.close();
    });
  });

  // --------------------------------------------------------------------------
  // Stream cancellation
  // --------------------------------------------------------------------------

  describe('stream cancellation', () => {
    it('should abort stream on stream_cancel message', async () => {
      let releaseSecond!: () => void;
      let generatorClosed = false;
      let completedNormally = false;

      async function* gatedStream() {
        try {
          yield { type: 'loop_started', loopId: 'loop_1' };
          await new Promise<void>(resolve => {
            releaseSecond = resolve;
          });
          yield { type: 'message_created', message: { id: 'm2' } };
          completedNormally = true;
        } finally {
          generatorClosed = true;
        }
      }
      (mockServer.handleStream as ReturnType<typeof vi.fn>).mockImplementation(() => gatedStream());

      const { ws, serverWs } = await connectAndAuth(transport, port);
      const firstEventPromise = nextMessage(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_5',
          method: 'runLoop',
          params: { chatId: 'c1', mode: 'send', content: 'hi' },
        })
      );

      const firstEvent = await firstEventPromise;
      expect(firstEvent.kind).toBe('stream_event');

      const remainingPromise = collectStream(ws);
      // Wait for the server's message handler to process stream_cancel before
      // releasing the generator's next yield.
      const cancelProcessed = new Promise<void>(resolve => {
        serverWs.once('message', () => resolve());
      });
      ws.send(JSON.stringify({ kind: 'stream_cancel', requestId: 'req_5' }));
      await cancelProcessed;

      releaseSecond();

      const remaining = await remainingPromise;
      expect(remaining).toHaveLength(1);
      const endMsg = remaining[0] as StreamEndEnvelope;
      expect(endMsg.kind).toBe('stream_end');
      expect(endMsg.status).toBe('aborted');
      expect(generatorClosed).toBe(true);
      expect(completedNormally).toBe(false);

      ws.close();
    });
  });

  // --------------------------------------------------------------------------
  // Per-connection auth gate
  // --------------------------------------------------------------------------

  describe('auth gate', () => {
    it('rejects a one-shot RPC before init and closes the socket (4001)', async () => {
      const ws = await connectClient(port);
      const errPromise = nextMessage(ws);
      const closePromise = nextClose(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_pre_init',
          method: 'listProjects',
          params: {},
        })
      );

      const err = await errPromise;
      expect(err.kind).toBe('error');
      expect((err as ErrorEnvelope).code).toBe('NOT_INITIALIZED');
      expect(await closePromise).toBe(4001);
      // The unauthenticated request never reached the engine.
      expect(mockServer.handleRequest).not.toHaveBeenCalled();
    });

    it('rejects a stream RPC before init and closes the socket (4001)', async () => {
      const ws = await connectClient(port);
      const errPromise = nextMessage(ws);
      const closePromise = nextClose(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_pre_init_stream',
          method: 'attachChat',
          params: { chatId: 'c1' },
        })
      );

      const err = await errPromise;
      expect((err as ErrorEnvelope).code).toBe('NOT_INITIALIZED');
      expect(await closePromise).toBe(4001);
      expect(mockServer.handleStream).not.toHaveBeenCalled();
    });

    it('rejects a data frame racing ahead of the init ack — the ordering contract the client transport honors', async () => {
      // The reconnecting client MUST await the init response before
      // replaying anything: `authenticated` flips only after the init
      // handler resolves, so a data frame that arrives while init is
      // still in flight gets NOT_INITIALIZED + close 4001.
      let resolveInit!: (value: unknown) => void;
      (mockServer.handleRequest as ReturnType<typeof vi.fn>).mockImplementation(
        (method: string) => {
          if (method === 'init') {
            return new Promise(resolve => {
              resolveInit = resolve;
            });
          }
          return Promise.resolve([]);
        }
      );

      const ws = await connectClient(port);
      const closePromise = nextClose(ws);
      const received: ServerMessage[] = [];
      ws.on('message', (data: Buffer) => {
        received.push(JSON.parse(data.toString()) as ServerMessage);
      });

      ws.send(
        JSON.stringify({ kind: 'request', requestId: 'init_slow', method: 'init', params: {} })
      );
      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_racing',
          method: 'listProjects',
          params: {},
        })
      );

      expect(await closePromise).toBe(4001);
      const racingError = received.find(m => m.kind === 'error' && m.requestId === 'req_racing') as
        ErrorEnvelope | undefined;
      expect(racingError?.code).toBe('NOT_INITIALIZED');

      resolveInit({ ok: true });
    });

    it('allows a data RPC after a successful init', async () => {
      (mockServer.handleRequest as ReturnType<typeof vi.fn>).mockResolvedValue({ projects: [] });

      const { ws } = await connectAndAuth(transport, port);
      const msgPromise = nextMessage(ws);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_post_init',
          method: 'listProjects',
          params: {},
        })
      );

      const response = await msgPromise;
      expect(response.kind).toBe('response');
      expect((response as ResponseEnvelope).result).toEqual({ projects: [] });

      ws.close();
    });
  });

  // --------------------------------------------------------------------------
  // Disconnect cleanup
  // --------------------------------------------------------------------------

  describe('disconnect cleanup', () => {
    it('should abort active streams when client disconnects', async () => {
      let releaseNext!: () => void;
      let generatorClosed = false;
      let completedNormally = false;
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>(resolve => {
        resolveClosed = resolve;
      });

      async function* longStream() {
        try {
          yield { type: 'loop_started', loopId: 'loop_1' };
          await new Promise<void>(resolve => {
            releaseNext = resolve;
          });
          yield { type: 'message_created', message: { id: 'm2' } };
          completedNormally = true;
        } finally {
          generatorClosed = true;
          resolveClosed();
        }
      }
      (mockServer.handleStream as ReturnType<typeof vi.fn>).mockImplementation(() => longStream());

      const { ws, serverWs } = await connectAndAuth(transport, port);

      ws.send(
        JSON.stringify({
          kind: 'request',
          requestId: 'req_6',
          method: 'runLoop',
          params: { chatId: 'c1', mode: 'send', content: 'hi' },
        })
      );

      // Wait for the first event (stream has started)
      await nextMessage(ws);
      expect(transport.connectionCount).toBe(1);

      // Disconnect the client — the server aborts active streams on close
      const serverClosed = nextClose(serverWs);
      ws.close();
      await serverClosed;

      expect(transport.connectionCount).toBe(0);

      // Release the blocked generator — runStream sees the aborted controller
      // and breaks out of `for await`, invoking the generator's finally block.
      releaseNext();
      await closedPromise;

      expect(generatorClosed).toBe(true);
      expect(completedNormally).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // Malformed messages
  // --------------------------------------------------------------------------

  describe('malformed messages', () => {
    it('should ignore malformed JSON', async () => {
      const { ws } = await connectClientPair(transport, port);
      const pongPromise = nextMessage(ws);

      // Send malformed JSON followed by a ping — receiving pong proves the
      // server ignored the bad frame and kept the socket healthy.
      ws.send('not json at all');
      ws.send(JSON.stringify({ kind: 'ping' }));

      expect(await pongPromise).toEqual({ kind: 'pong' });
      expect(transport.connectionCount).toBe(1);
      ws.close();
    });
  });

  // --------------------------------------------------------------------------
  // Server close
  // --------------------------------------------------------------------------

  describe('close', () => {
    it('should disconnect all clients on close', async () => {
      const { ws: ws1 } = await connectClientPair(transport, port);
      const { ws: ws2 } = await connectClientPair(transport, port);
      expect(transport.connectionCount).toBe(2);

      const closed1 = nextClose(ws1);
      const closed2 = nextClose(ws2);

      // Close the transport (afterEach will skip the second close)
      await transport.close();

      await Promise.all([closed1, closed2]);
      expect(ws1.readyState).toBe(WebSocket.CLOSED);
      expect(ws2.readyState).toBe(WebSocket.CLOSED);
    });
  });
});
