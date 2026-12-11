/**
 * Message framing between the server and an engine host: a 4-byte
 * big-endian body length, then the body as `v8.serialize` output (so
 * `undefined`, `ArrayBuffer` and `BigInt` survive). Both ends decode frames
 * themselves inside try/catch; the server caps a frame's size before
 * buffering it.
 */

import type { Duplex } from 'node:stream';
import v8 from 'node:v8';

const HEADER_BYTES = 4;
const MAX_BODY_BYTES = 0xffff_ffff;

/** A message as the buffers of one frame. Throws when the value can't be serialized. */
export function encodeFrame(message: unknown): { buffers: [Buffer, Buffer]; bytes: number } {
  const body = v8.serialize(message);
  if (body.length > MAX_BODY_BYTES) throw new RangeError('message too large to frame');
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  header.writeUInt32BE(body.length, 0);
  return { buffers: [header, body], bytes: body.length };
}

/** Write a frame's buffers as one unit. */
export function writeFrame(
  socket: Duplex,
  buffers: readonly Buffer[],
  callback?: (error?: Error | null) => void
): void {
  socket.cork();
  buffers.forEach((buffer, index) =>
    socket.write(buffer, index === buffers.length - 1 ? callback : undefined)
  );
  socket.uncork();
}

export interface FrameReaderOptions {
  /** Largest body accepted; a larger header is reported before any of the body is buffered */
  maxBodyBytes: number;
  onMessage(message: unknown): void;
  /** Called once; the reader ignores everything after it */
  onBadFrame(reason: string): void;
}

/** Reassembles frames from stream chunks. */
export class FrameReader {
  private readonly options: FrameReaderOptions;
  private chunks: Buffer[] = [];
  private buffered = 0;
  /** Body length of the frame being read; -1 while its header is incomplete */
  private bodyBytes = -1;
  private broken = false;

  constructor(options: FrameReaderOptions) {
    this.options = options;
  }

  push(chunk: Buffer): void {
    if (this.broken) return;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    for (;;) {
      if (this.bodyBytes < 0) {
        if (this.buffered < HEADER_BYTES) return;
        this.bodyBytes = this.take(HEADER_BYTES).readUInt32BE(0);
        if (this.bodyBytes > this.options.maxBodyBytes) {
          this.fail(
            `a ${this.bodyBytes}-byte message is over the ${this.options.maxBodyBytes}-byte limit`
          );
          return;
        }
      }
      if (this.buffered < this.bodyBytes) return;
      const body = this.take(this.bodyBytes);
      this.bodyBytes = -1;
      let message: unknown;
      try {
        message = v8.deserialize(body);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.fail(`a message didn't decode: ${detail}`);
        return;
      }
      this.options.onMessage(message);
      if (this.broken) return;
    }
  }

  private fail(reason: string): void {
    this.broken = true;
    this.chunks = [];
    this.buffered = 0;
    this.options.onBadFrame(reason);
  }

  /** The next `count` buffered bytes, joining chunks only when a frame spans several. */
  private take(count: number): Buffer {
    this.buffered -= count;
    if (count === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (first.length >= count) {
      if (first.length === count) this.chunks.shift();
      else this.chunks[0] = first.subarray(count);
      return first.subarray(0, count);
    }
    const parts: Buffer[] = [];
    let needed = count;
    let consumed = 0;
    while (needed > 0) {
      const chunk = this.chunks[consumed];
      if (chunk.length <= needed) {
        parts.push(chunk);
        needed -= chunk.length;
        consumed++;
      } else {
        parts.push(chunk.subarray(0, needed));
        this.chunks[consumed] = chunk.subarray(needed);
        needed = 0;
      }
    }
    this.chunks.splice(0, consumed);
    return Buffer.concat(parts, count);
  }
}
