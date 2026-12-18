/**
 * Hand control back to the host for one macrotask, so other RPCs on the
 * worker or the server's event loop get a turn during long work. Not
 * `setTimeout(0)`: that clamps to ~1 ms in Node and 4 ms for nested browser
 * timers.
 */
export function yieldToHost(): Promise<void> {
  if (typeof globalThis.setImmediate === 'function') {
    return new Promise(resolve => globalThis.setImmediate(resolve));
  }
  return new Promise(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}
