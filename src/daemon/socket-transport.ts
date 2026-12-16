import type { Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/**
 * MCP SDK Transport backed by a Unix Domain Socket (NDJSON line framing).
 */
export class SocketServerTransport implements Transport {
  private readonly decoder = new StringDecoder('utf8');
  private buffer: string;
  private started = false;
  private closed = false;
  private decoderEnded = false;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  constructor(
    private readonly socket: Socket,
    initialBuffer: string | Buffer = ''
  ) {
    this.buffer = typeof initialBuffer === 'string' ? initialBuffer : this.decoder.write(initialBuffer);
  }

  private readonly handleData = (chunk: Buffer | string) => {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.drainBuffer();
  };

  private readonly handleError = (err: Error) => {
    this.onerror?.(err);
  };

  private flushDecoderTail(): string {
    if (this.decoderEnded) return '';
    this.decoderEnded = true;
    return this.decoder.end();
  }

  private readonly handleClose = () => {
    if (this.closed) return;
    const tail = this.flushDecoderTail();
    if (tail) {
      this.buffer += tail;
      this.drainBuffer();
    }
    this.closed = true;
    this.cleanupListeners();
    this.onclose?.();
  };

  private drainBuffer(): void {
    while (!this.closed) {
      const idx = this.buffer.indexOf('\n');
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const parsed = JSONRPCMessageSchema.parse(JSON.parse(line));
        this.onmessage?.(parsed);
      } catch (err) {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private cleanupListeners(): void {
    this.socket.off('data', this.handleData);
    this.socket.off('error', this.handleError);
    this.socket.off('close', this.handleClose);
  }

  async start(): Promise<void> {
    if (this.started) {
      throw new Error('SocketServerTransport already started');
    }
    this.started = true;
    this.socket.on('data', this.handleData);
    this.socket.on('error', this.handleError);
    this.socket.on('close', this.handleClose);
    if (this.buffer.length > 0) {
      queueMicrotask(() => this.drainBuffer());
    }
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    const payload = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.socket.off('drain', onDrain);
        this.socket.off('error', onError);
        this.socket.off('close', onClose);
      };
      const onDrain = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      this.socket.once('drain', onDrain);
      this.socket.once('error', onError);
      this.socket.once('close', onClose);

      try {
        if (this.socket.write(payload) && !settled) {
          settled = true;
          cleanup();
          resolve();
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.flushDecoderTail();
    this.cleanupListeners();
    if (!this.socket.destroyed) {
      this.socket.end();
    }
    this.onclose?.();
  }
}
